import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
} from "react";
import { useStore } from "zustand";
import {
  DESKTOP_FULLSCREEN_EVENT,
  DESKTOP_SHORTCUT_CAPTURE_EVENT,
  DESKTOP_WINDOW_EVENT,
  getNativeViewerEngine,
  setSystemShortcutCapture,
} from "../../bridge/desktop-bridge";
import {
  FULLSCREEN_SHORTCUT,
  formatShortcut,
  isEditableTarget,
} from "../../bridge/shortcuts";
import { hasOpenOverlay, notifyOverlayLayout } from "../../bridge/top-layer-registry";
import { engine } from "../../core/engine";
import { useI18n } from "../../core/i18n";
import {
  createLiveController,
  isLiveSessionActive,
} from "../../core/live-store";
import { routerStore } from "../../core/router-store";
import {
  SCREEN_CHROMA_CHOICES,
  SCREEN_CODEC_CHOICES,
  SCREEN_FPS_CHOICES,
  SCREEN_PACING_CHOICES,
  SCREEN_WIDTH_CHOICES,
  leaveScreenFullscreen,
  requestScreenFullScreen,
  screenPreferencesStore,
  setScreenKeysCaptured,
  useScreenPreferences,
  windowFullscreenChanged,
  type ScreenChromaChoice,
  type ScreenCodecChoice,
  type ScreenFpsChoice,
  type ScreenFullscreen,
  type ScreenPacingChoice,
  type ScreenWidthChoice,
} from "../../core/screen-client";
import { DesktopIcon } from "../../icons";
import {
  Button,
  IconButton,
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  StatusDot,
  Toolbar,
  isImeComposing,
  showToast,
} from "../../primitives";
import { LiveHud, LiveToolbarButton } from "./LiveHud";
import { LiveWebAudioEngine } from "./LiveWebAudio";
import { NativeMetalStage } from "./NativeMetalStage";
import { getRemoteCopy, localizeRemoteMessage, type RemoteCopy } from "./remote-copy";
import { uploadDroppedFilesToScreen } from "./screen-upload";
import type {
  RemoteStageStatus,
  RemoteTelemetrySnapshot,
  ScreenTransportMode,
} from "./stage-types";
import {
  resolveLocalDesktopEnv,
  useRemoteComputer,
  useRemoteWindowVisible,
} from "./use-remote-computer";
import { WebRtcScreenStage } from "./WebRtcScreenStage";
import "./RemoteScreenWorkspace.css";

interface RemoteScreenWorkspaceProps {
  computerKey: string;
  /** Set true only when WorkspaceTopBar is intentionally omitted above this view. */
  standaloneChrome?: boolean;
}

interface ScreenAccessInfo {
  supported: boolean;
  recording?: boolean | null;
  control?: boolean | null;
  problem?: string;
}

const INITIAL_STAGE_STATUS: RemoteStageStatus = {
  phase: "connecting",
  live: false,
  displays: [],
  controlling: false,
  controlRequested: false,
  canControl: true,
  telemetry: { engine: "webrtc" },
};

function sameTelemetrySnapshot(
  a: RemoteTelemetrySnapshot,
  b: RemoteTelemetrySnapshot,
): boolean {
  return (
    a.engine === b.engine &&
    a.transport === b.transport &&
    a.path === b.path &&
    a.width === b.width &&
    a.height === b.height &&
    a.fps === b.fps &&
    a.codec === b.codec &&
    a.chroma === b.chroma &&
    a.bitrateMbps === b.bitrateMbps &&
    a.rttMs === b.rttMs &&
    a.hardware === b.hardware &&
    a.displayFps === b.displayFps &&
    a.fecRecovered === b.fecRecovered &&
    a.ltrRecoveries === b.ltrRecoveries
  );
}

interface TelemetryStore {
  getSnapshot: () => RemoteTelemetrySnapshot;
  subscribe: (listener: () => void) => () => void;
  set: (next: RemoteTelemetrySnapshot) => void;
}

function createTelemetryStore(initial: RemoteTelemetrySnapshot): TelemetryStore {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next) => {
      if (sameTelemetrySnapshot(current, next)) return;
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

/**
 * Compares structural stage status only — high-frequency 1 Hz telemetry (`fps`, `bitrateMbps`,
 * `rttMs`) flows through `TelemetryStore` so `RemoteScreenWorkspace` never re-renders every second.
 */
function sameStageStatus(a: RemoteStageStatus, b: RemoteStageStatus): boolean {
  if (a === b) return true;
  if (
    a.phase !== b.phase ||
    a.live !== b.live ||
    a.controlling !== b.controlling ||
    a.controlRequested !== b.controlRequested ||
    a.canControl !== b.canControl ||
    a.audioAvailable !== b.audioAvailable ||
    a.audioMuted !== b.audioMuted ||
    a.taken !== b.taken ||
    a.idle !== b.idle ||
    a.error !== b.error ||
    a.notice !== b.notice ||
    a.displays.length !== b.displays.length
  ) {
    return false;
  }
  for (let i = 0; i < a.displays.length; i += 1) {
    if (
      a.displays[i]?.index !== b.displays[i]?.index ||
      a.displays[i]?.name !== b.displays[i]?.name
    ) {
      return false;
    }
  }
  return true;
}

function formatPathLabel(
  path: RemoteStageStatus["telemetry"]["path"],
  copy: RemoteCopy,
): string {
  if (path === "direct") return copy.screenPathDirect;
  if (path === "lan") return copy.screenPathLan;
  if (path === "relay") return copy.screenPathTurn;
  if (path === "socket") return copy.screenPathRelay;
  return "—";
}

function formatEngineLabel(
  telemetry: RemoteStageStatus["telemetry"],
  copy: RemoteCopy,
): string {
  if (telemetry.engine === "dxgi") {
    return telemetry.transport === "native-udp" ? copy.screenEngineNativeUdpDxgi : copy.screenEngineDxgi;
  }
  if (telemetry.engine === "metal") {
    return telemetry.transport === "native-udp" ? copy.screenEngineNativeUdpMetal : copy.screenEngineMetal;
  }
  if (telemetry.engine === "compat") return copy.screenEngineCompat;
  return copy.screenEngineWebRtc;
}

function hasFilesInTransfer(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false;
  if (dt.files && dt.files.length > 0) return true;
  if (dt.types && Array.from(dt.types).includes("Files")) return true;
  return false;
}

/**
 * Isolated quiet inline connection quality pill: subscribes to path, rounded RTT, and rounded FPS
 * inside a memo boundary so 1 Hz telemetry updates never re-render the surrounding workspace.
 */
const RemoteSubbarMeta = memo(function RemoteSubbarMeta({
  store,
  copy,
}: {
  store: TelemetryStore;
  copy: RemoteCopy;
}): JSX.Element {
  const summaryKey = useSyncExternalStore(
    store.subscribe,
    () => {
      const t = store.getSnapshot();
      const rtt =
        t.rttMs !== undefined && Number.isFinite(t.rttMs)
          ? String(Math.max(1, Math.round(t.rttMs)))
          : "";
      const fps =
        t.fps !== undefined && Number.isFinite(t.fps) && t.fps > 0
          ? String(Math.round(t.fps))
          : "";
      return `${t.engine}|${t.transport ?? ""}|${t.path ?? ""}|${rtt}|${fps}`;
    },
  );
  const [engine, transport, path, rtt, fps] = summaryKey.split("|");
  const engineLabel = formatEngineLabel(
    {
      engine: engine as RemoteTelemetrySnapshot["engine"],
      transport: (transport || undefined) as RemoteTelemetrySnapshot["transport"],
    },
    copy,
  );
  const pathLabel = path
    ? formatPathLabel(path as RemoteTelemetrySnapshot["path"], copy)
    : undefined;
  const rttNum = rtt ? Number(rtt) : undefined;
  const fpsNum = fps ? Number(fps) : undefined;
  const degraded = Boolean(
    (rttNum !== undefined && rttNum >= 120) ||
      (fpsNum !== undefined && fpsNum < 20) ||
      path === "relay" ||
      path === "socket",
  );
  const rttLabel = rtt ? `${rtt}ms` : undefined;
  const fpsLabel = fps ? `${fps} FPS` : undefined;
  const routeText = pathLabel ?? engineLabel;
  const tooltipText = [engineLabel, pathLabel, rttLabel, fpsLabel]
    .filter(Boolean)
    .join(" · ");

  return (
    <span
      className="ls-remote-subbar__meta ls-remote-quality-pill no-drag"
      data-quality={degraded ? "degraded" : "good"}
      title={tooltipText}
    >
      <StatusDot tone={degraded ? "waiting" : "ok"} size="sm" />
      <span>{routeText}</span>
      {rttLabel ? (
        <>
          <span className="ls-remote-subbar__meta-sep" aria-hidden="true">
            ·
          </span>
          <span>{rttLabel}</span>
        </>
      ) : null}
      {fpsLabel ? (
        <>
          <span className="ls-remote-subbar__meta-sep" aria-hidden="true">
            ·
          </span>
          <span>{fpsLabel}</span>
        </>
      ) : null}
    </span>
  );
});

/** Isolated telemetry popover body: subscribes only while the Popover is mounted/open. */
const RemoteTelemetryGrid = memo(function RemoteTelemetryGrid({
  store,
  copy,
  fallbackMaxFps,
  codecShortBadge,
}: {
  store: TelemetryStore;
  copy: RemoteCopy;
  fallbackMaxFps: ScreenFpsChoice | undefined;
  codecShortBadge: string;
}): JSX.Element {
  const telemetry = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return (
    <div className="ls-remote-telemetry-grid">
      <div className="ls-remote-telemetry-cell">
        <span className="ls-remote-telemetry-cell__label">
          {copy.screenMetricEngine}
        </span>
        <span className="ls-remote-telemetry-cell__value">
          {formatEngineLabel(telemetry, copy)}
        </span>
      </div>
      <div className="ls-remote-telemetry-cell">
        <span className="ls-remote-telemetry-cell__label">
          {copy.screenMetricPath}
        </span>
        <span className="ls-remote-telemetry-cell__value">
          {formatPathLabel(telemetry.path, copy)}
        </span>
      </div>
      <div className="ls-remote-telemetry-cell">
        <span className="ls-remote-telemetry-cell__label">
          {copy.screenMetricResolution}
        </span>
        <span className="ls-remote-telemetry-cell__value">
          {telemetry.width && telemetry.height
            ? `${telemetry.width}×${telemetry.height}`
            : "—"}
        </span>
      </div>
      <div className="ls-remote-telemetry-cell">
        <span className="ls-remote-telemetry-cell__label">
          {copy.screenMetricFps}
        </span>
        <span className="ls-remote-telemetry-cell__value">
          {telemetry.fps !== undefined
            ? `${telemetry.fps} FPS`
            : fallbackMaxFps
              ? `≤ ${fallbackMaxFps} FPS`
              : "—"}
        </span>
      </div>
      <div className="ls-remote-telemetry-cell">
        <span className="ls-remote-telemetry-cell__label">
          {copy.screenMetricCodec}
        </span>
        <span className="ls-remote-telemetry-cell__value">
          {telemetry.codec ?? codecShortBadge}
        </span>
      </div>
      <div className="ls-remote-telemetry-cell">
        <span className="ls-remote-telemetry-cell__label">
          {copy.screenMetricBitrate}
        </span>
        <span className="ls-remote-telemetry-cell__value">
          {telemetry.bitrateMbps !== undefined
            ? `${telemetry.bitrateMbps} Mbps`
            : "—"}
        </span>
      </div>
      <div className="ls-remote-telemetry-cell">
        <span className="ls-remote-telemetry-cell__label">
          {copy.screenMetricRtt}
        </span>
        <span className="ls-remote-telemetry-cell__value">
          {telemetry.rttMs !== undefined
            ? `${Math.round(telemetry.rttMs)} ms`
            : "—"}
        </span>
      </div>
      <div className="ls-remote-telemetry-cell">
        <span className="ls-remote-telemetry-cell__label">
          {copy.screenMetricDecode}
        </span>
        <span className="ls-remote-telemetry-cell__value">
          {telemetry.hardware === undefined
            ? "—"
            : telemetry.hardware
              ? copy.screenDecodeHardware
              : copy.screenDecodeSoftware}
        </span>
      </div>
    </div>
  );
});

/**
 * Unified Remote Screen Workspace (`#7` §3.4, `#10` §2.1, `#18`, `#30`).
 * Single-header contextual HUD strip (`.ls-remote-subbar`), codec selector (including HEVC / H.264 on macOS!),
 * clipboard/privacy tools, and `tabular-nums` telemetry across macOS Native Metal
 * (`NativeMetalStage`) and Windows / Fallback WebRTC (`WebRtcScreenStage`).
 */
export function RemoteScreenWorkspace({
  computerKey,
  standaloneChrome = true,
}: RemoteScreenWorkspaceProps): JSX.Element {
  const { locale, t } = useI18n();
  const copy = getRemoteCopy(locale);
  const prefs = useScreenPreferences();
  const windowVisible = useRemoteWindowVisible();
  const activeRoute = useStore(routerStore, (s) => s.activeRoute);
  const sidebarHidden = useStore(routerStore, (s) => s.sidebarHidden);
  const canGoBack = useStore(routerStore, (s) => s.canGoBack);
  const canGoForward = useStore(routerStore, (s) => s.canGoForward);

  const {
    connection,
    displayName,
    remotePlatform,
    platformIcon,
    online,
    statusTone,
    machineInfo,
  } = useRemoteComputer(computerKey, { retainStreams: true });

  const isRouteActive =
    activeRoute.kind === "screen" && activeRoute.computerKey === computerKey;

  const liveController = useMemo(() => createLiveController(), []);
  // Field selectors: the live store is written on every transcript delta,
  // usage notice and audio flush, and this page only reads these six.
  const liveSessionState = useStore(liveController.store, (s) => s.state);
  const liveStoreSupported = useStore(liveController.store, (s) => s.supported);
  const liveVoiceEnabled = useStore(liveController.store, (s) => s.voiceEnabled);
  const liveMicMuted = useStore(liveController.store, (s) => s.micMuted);
  const livePttPressed = useStore(liveController.store, (s) => s.pttPressed);
  const liveVoiceMode = useStore(liveController.store, (s) => s.voiceMode);
  const liveActive = isLiveSessionActive(liveSessionState);
  const liveLevelSetterRef = useRef<((level: number) => void) | undefined>(undefined);
  const liveAudioRef = useRef<LiveWebAudioEngine | undefined>(undefined);

  const [started, setStarted] = useState(true);
  const [revision, setRevision] = useState(0);
  const [transportMode, setTransportMode] =
    useState<ScreenTransportMode>("auto");
  const [fallbackReason, setFallbackReason] = useState<string | undefined>(
    undefined,
  );
  const telemetryStore = useMemo(
    () => createTelemetryStore(INITIAL_STAGE_STATUS.telemetry),
    [],
  );
  const [stageStatus, setStageStatus] =
    useState<RemoteStageStatus>(INITIAL_STAGE_STATUS);
  const handleTelemetryChange = useCallback(
    (next: RemoteTelemetrySnapshot) => {
      telemetryStore.set(next);
    },
    [telemetryStore],
  );
  const handleStageStatusChange = useCallback(
    (next: RemoteStageStatus) => {
      telemetryStore.set(next.telemetry);
      setStageStatus((prev) => (sameStageStatus(prev, next) ? prev : next));
    },
    [telemetryStore],
  );
  const handleDisplayChange = useCallback(
    (nextDisplay: number) => {
      screenPreferencesStore.getState().setComputerDisplay(computerKey, nextDisplay);
    },
    [computerKey],
  );
  const handleRouteHintChange = useCallback(
    (nextHint: "direct" | "relay") => {
      screenPreferencesStore.getState().setComputerRouteHint(computerKey, nextHint);
    },
    [computerKey],
  );
  const handleStageFallback = useCallback((reason: string) => {
    setFallbackReason(reason);
  }, []);

  const [accessState, setAccessState] = useState<{
    loading: boolean;
    data?: ScreenAccessInfo;
    error?: string;
  }>({ loading: false });
  const [askingAccess, setAskingAccess] = useState(false);

  const [keysCaptured, setKeysCaptured] = useState(false);
  const [systemShortcutsCaptured, setSystemShortcutsCaptured] = useState(false);
  const systemShortcutsRef = useRef(false);
  systemShortcutsRef.current = systemShortcutsCaptured;
  const [audioEnabled, setAudioEnabled] = useState(false);
  const audioUnlockRef = useRef<(() => void) | undefined>(undefined);
  const dragDepthRef = useRef(0);
  const [dragOverUpload, setDragOverUpload] = useState(false);
  const [uploadBanner, setUploadBanner] = useState<string | undefined>(undefined);
  const [privacy, setPrivacy] = useState<{
    curtain: boolean;
    lockOnDisconnect: boolean;
    supported: boolean;
  }>({ curtain: false, lockOnDisconnect: false, supported: true });
  const [transientNote, setTransientNote] = useState<string | undefined>(
    undefined,
  );

  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenDockRevealed, setFullscreenDockRevealed] = useState(false);
  const fullscreenStateRef = useRef<ScreenFullscreen>({
    owns: false,
    fullscreen: false,
  });
  const dockHideTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const dockHoveredRef = useRef(false);

  const localEnv = resolveLocalDesktopEnv();
  const isMacClient =
    localEnv.localPlatform === "macos" &&
    (typeof document === "undefined" ||
      document.documentElement.dataset.platform !== "windows");
  const fullscreenShortcut = isMacClient
    ? "⌃⇧⌘F"
    : localEnv.localPlatform === "windows" || localEnv.localPlatform === "linux"
      ? "F11"
      : formatShortcut(FULLSCREEN_SHORTCUT);
  const nativeViewerEngine = getNativeViewerEngine();
  const canUseNativeMetal =
    localEnv.electron &&
    (localEnv.localPlatform === "macos" ||
      (localEnv.localPlatform === "windows" && nativeViewerEngine === "dxgi"));
  const canUseSystemShortcutCapture =
    localEnv.electron && localEnv.localPlatform === "macos";
  const useNativeMetal = canUseNativeMetal && !fallbackReason;
  const nativeLiveAudio = useNativeMetal && isMacClient;
  const selectedDisplay = prefs.byComputer[computerKey]?.display ?? 0;
  const rememberedFastRelay = prefs.byComputer[computerKey]?.routeHint === "relay";
  const liveSupported = Boolean(
    machineInfo?.capabilities?.live || liveStoreSupported,
  );

  // Attach Live controller to the active computer link & query capabilities.
  useEffect(() => {
    if (!connection || !online) {
      liveController.detach();
      liveController.reset();
      return undefined;
    }
    liveController.attachLink(connection.link, {
      nativeAudioChannel: nativeLiveAudio,
    });
    if (machineInfo?.capabilities?.live) {
      void liveController.loadCapabilities();
    }
    return () => {
      liveController.detach();
    };
  }, [
    computerKey,
    connection,
    liveController,
    machineInfo?.capabilities?.live,
    nativeLiveAudio,
    online,
  ]);

  // Browser / non-native WebRTC audio fallback (AudioWorklet 16kHz uplink + 24kHz <audio> AEC downlink).
  useEffect(() => {
    if (!liveActive || nativeLiveAudio || !liveVoiceEnabled) {
      liveAudioRef.current?.dispose();
      liveAudioRef.current = undefined;
      return undefined;
    }
    const audio = new LiveWebAudioEngine({
      onFrame: (pcm16Base64, sampleRate) => {
        void liveController.sendAudioFrame(pcm16Base64, sampleRate);
      },
      onLevel: (level) => {
        liveLevelSetterRef.current?.(level);
      },
    });
    liveAudioRef.current = audio;
    const unsubOut = liveController.subscribeAudioOut((chunk) => {
      audio.playChunk(chunk.audioEpoch, chunk.pcm16Base64, chunk.sampleRate);
    });
    const unsubFlush = liveController.subscribeAudioFlush((flush) => {
      audio.flush(flush.audioEpoch);
    });
    void audio.startCapture();
    return () => {
      unsubOut();
      unsubFlush();
      audio.dispose();
      if (liveAudioRef.current === audio) liveAudioRef.current = undefined;
    };
  }, [liveActive, liveController, liveVoiceEnabled, nativeLiveAudio]);

  useEffect(() => {
    const audio = liveAudioRef.current;
    if (!audio) return;
    audio.setMuted(liveMicMuted);
    audio.setTransmitAllowed(
      liveVoiceMode === "handsfree" || livePttPressed,
    );
  }, [liveMicMuted, livePttPressed, liveVoiceMode]);

  const handleToggleLive = useCallback(() => {
    const cur = liveController.getState();
    if (isLiveSessionActive(cur.state)) {
      void liveController.stop();
      return;
    }
    audioUnlockRef.current?.();
    void liveController.start({
      display: String(selectedDisplay),
      nativeAudioChannel: nativeLiveAudio,
    });
  }, [liveController, nativeLiveAudio, selectedDisplay]);

  const flashNote = useCallback((note: string) => {
    setTransientNote(note);
    setTimeout(() => {
      setTransientNote((current) => (current === note ? undefined : current));
    }, 2_400);
  }, []);

  // Reset per-computer transient state when switching computers.
  useEffect(() => {
    setFallbackReason(undefined);
    setStageStatus(INITIAL_STAGE_STATUS);
    telemetryStore.set(INITIAL_STAGE_STATUS.telemetry);
    setStarted(true);
    setAudioEnabled(false);
    setDragOverUpload(false);
    dragDepthRef.current = 0;
    liveController.reset();
    if (canUseSystemShortcutCapture && systemShortcutsRef.current) {
      systemShortcutsRef.current = false;
      setSystemShortcutsCaptured(false);
      void setSystemShortcutCapture(false);
    }
  }, [canUseSystemShortcutCapture, computerKey, liveController, telemetryStore]);

  // The host keeps the curtain and lock-on-disconnect between viewers: show what it has, per
  // computer, so the first click changes what it says it changes.
  useEffect(() => {
    setPrivacy({ curtain: false, lockOnDisconnect: false, supported: true });
    if (!connection || !online) return undefined;
    let alive = true;
    connection.link
      .call("screen.privacy", {})
      .then((res) => {
        if (alive) setPrivacy(res);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [computerKey, connection, online]);

  // Query `screen.access` when connected so permission & capability issues have proactive guidance.
  const refreshAccess = useCallback(
    async (ask = false) => {
      if (!connection || !online) return;
      if (ask) setAskingAccess(true);
      else setAccessState((prev) => ({ ...prev, loading: true, error: undefined }));
      try {
        const res = await connection.link.call(
          "screen.access",
          ask ? { ask: true } : {},
        );
        setAccessState({ loading: false, data: res });
      } catch (err) {
        setAccessState({
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (ask) setAskingAccess(false);
      }
    },
    [connection, online],
  );

  useEffect(() => {
    void refreshAccess(false);
  }, [refreshAccess]);

  // Manage system shortcut forwarding (`screenKeys`) cleanly across focus/route changes.
  const applyKeysCaptured = useCallback((next: boolean) => {
    setKeysCaptured(next);
    setScreenKeysCaptured(next);
  }, []);

  useEffect(() => {
    if (!isRouteActive || !windowVisible || !started) {
      setScreenKeysCaptured(false);
    } else if (keysCaptured) {
      setScreenKeysCaptured(true);
    }
  }, [isRouteActive, keysCaptured, started, windowVisible]);

  useEffect(() => {
    return () => {
      setScreenKeysCaptured(false);
    };
  }, []);

  // Manage macOS native CGEventTap system shortcut capture with automatic blur/unmount/disconnect reset.
  const applySystemShortcutCapture = useCallback(
    async (enabled: boolean): Promise<boolean> => {
      if (!canUseSystemShortcutCapture) {
        systemShortcutsRef.current = false;
        setSystemShortcutsCaptured(false);
        return false;
      }
      if (!enabled) {
        systemShortcutsRef.current = false;
        setSystemShortcutsCaptured(false);
        await setSystemShortcutCapture(false);
        return false;
      }
      const applied = await setSystemShortcutCapture(true);
      systemShortcutsRef.current = applied;
      setSystemShortcutsCaptured(applied);
      if (applied) setScreenKeysCaptured(true);
      return applied;
    },
    [canUseSystemShortcutCapture],
  );

  useEffect(() => {
    if (!canUseSystemShortcutCapture) return undefined;
    if (!isRouteActive || !windowVisible || !started || !online || !connection) {
      if (systemShortcutsRef.current) {
        systemShortcutsRef.current = false;
        setSystemShortcutsCaptured(false);
        void setSystemShortcutCapture(false);
      }
      return undefined;
    }
    return undefined;
  }, [canUseSystemShortcutCapture, connection, isRouteActive, online, started, windowVisible]);

  useEffect(() => {
    if (!canUseSystemShortcutCapture || typeof window === "undefined") return undefined;
    const onBlur = () => {
      if (systemShortcutsRef.current) {
        systemShortcutsRef.current = false;
        setSystemShortcutsCaptured(false);
      }
      void setSystemShortcutCapture(false);
    };
    const onMainSync = (event: Event) => {
      const captured = (event as CustomEvent<{ captured?: unknown }>).detail?.captured;
      if (captured === false) {
        systemShortcutsRef.current = false;
        setSystemShortcutsCaptured(false);
      }
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener(DESKTOP_SHORTCUT_CAPTURE_EVENT, onMainSync);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener(DESKTOP_SHORTCUT_CAPTURE_EVENT, onMainSync);
      systemShortcutsRef.current = false;
      void setSystemShortcutCapture(false);
    };
  }, [canUseSystemShortcutCapture]);

  // Manage desktop window fullscreen synchronization.
  const setFullscreenEnabled = useCallback(
    (enabled: boolean) => {
      if (!enabled) {
        clearTimeout(dockHideTimerRef.current);
        const next = leaveScreenFullscreen(fullscreenStateRef.current);
        if (next) fullscreenStateRef.current = next;
        setFullscreen(false);
        setFullscreenDockRevealed(false);
        requestScreenFullScreen(false);
        return;
      }
      fullscreenStateRef.current = {
        ...fullscreenStateRef.current,
        owns: true,
      };
      const accepted = requestScreenFullScreen(true, {
        immersive:
          localEnv.localPlatform === "macos" ||
          remotePlatform === "darwin" ||
          remotePlatform === "macos",
      });
      if (!accepted) {
        fullscreenStateRef.current = { owns: false, fullscreen: true };
        setFullscreen(true);
      }
    },
    [localEnv.localPlatform, remotePlatform],
  );

  // Briefly show the expanded floating menu on fullscreen entry, then settle into the resting
  // semi-transparent floating pill until hovered.
  const scheduleDockCollapse = useCallback((delayMs: number) => {
    clearTimeout(dockHideTimerRef.current);
    dockHideTimerRef.current = setTimeout(() => {
      if (dockHoveredRef.current || hasOpenOverlay()) {
        scheduleDockCollapse(400);
        return;
      }
      setFullscreenDockRevealed(false);
    }, delayMs);
  }, []);

  useEffect(() => {
    if (!fullscreen) {
      clearTimeout(dockHideTimerRef.current);
      dockHoveredRef.current = false;
      setFullscreenDockRevealed(false);
      return undefined;
    }
    setFullscreenDockRevealed(true);
    scheduleDockCollapse(1_800);
    return () => {
      clearTimeout(dockHideTimerRef.current);
    };
  }, [fullscreen, scheduleDockCollapse]);

  useEffect(() => {
    if (typeof window === "undefined" || !isRouteActive) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposing(event)) return;
      if (
        fullscreen &&
        event.key === "Escape" &&
        (!prefs.control || !stageStatus.live) &&
        !keysCaptured &&
        !hasOpenOverlay()
      ) {
        event.preventDefault();
        setFullscreenEnabled(false);
        return;
      }
      const isBareF11 =
        event.key === "F11" &&
        !event.altKey &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey;
      const isMacScreenFullscreenChord =
        event.ctrlKey &&
        event.shiftKey &&
        event.metaKey &&
        !event.altKey &&
        event.key.toLowerCase() === "f";
      // Plain ⌃⌘F belongs to macOS native App Fullscreen; only intercept it when already inside
      // remote-screen fullscreen so the user can cleanly exit with either chord.
      const isMacExitFullscreenChord =
        fullscreen &&
        event.ctrlKey &&
        event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f";
      if (isBareF11 || isMacScreenFullscreenChord || isMacExitFullscreenChord) {
        if (document.querySelector("dialog[open]")) return;
        if (!fullscreen && (hasOpenOverlay() || isEditableTarget(event.target))) return;
        event.preventDefault();
        setFullscreenEnabled(!fullscreen);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [
    fullscreen,
    isRouteActive,
    keysCaptured,
    prefs.control,
     setFullscreenEnabled,
    stageStatus.live,
  ]);

  useEffect(() => {
    if (!isRouteActive || !windowVisible) {
      if (fullscreenStateRef.current.fullscreen) {
        setFullscreenEnabled(false);
      }
    }
  }, [isRouteActive, setFullscreenEnabled, windowVisible]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const syncFs = (nextFs: boolean, adopt: boolean) => {
      const updated = windowFullscreenChanged(
        fullscreenStateRef.current,
        nextFs,
        adopt,
      );
      if (!updated) return;
      fullscreenStateRef.current = {
        owns: updated.owns,
        fullscreen: updated.fullscreen,
      };
      setFullscreen(updated.fullscreen);
    };
    const onFsEvent = (event: Event) => {
      syncFs(
        (event as CustomEvent<{ fullscreen?: unknown }>).detail?.fullscreen ===
          true,
        false,
      );
    };
    const onWinEvent = (event: Event) => {
      // Never hijack macOS/OS native App window fullscreen (green traffic-light button / ⌃⌘F)
      // into remote-desktop-only fullscreen; only exit remote fullscreen if the OS window leaves fullscreen.
      syncFs(
        (event as CustomEvent<{ fullscreen?: unknown }>).detail?.fullscreen ===
          true,
        false,
      );
    };
    window.addEventListener(DESKTOP_FULLSCREEN_EVENT, onFsEvent);
    window.addEventListener(DESKTOP_WINDOW_EVENT, onWinEvent);
    return () => {
      window.removeEventListener(DESKTOP_FULLSCREEN_EVENT, onFsEvent);
      window.removeEventListener(DESKTOP_WINDOW_EVENT, onWinEvent);
      clearTimeout(dockHideTimerRef.current);
      if (fullscreenStateRef.current.owns) {
        requestScreenFullScreen(false);
      }
    };
  }, []);

  const handleReconnect = useCallback(() => {
    setStarted(true);
    setRevision((n) => n + 1);
  }, []);

  const handleRetryNativeMetal = useCallback(() => {
    setFallbackReason(undefined);
    setStarted(true);
    setRevision((n) => n + 1);
  }, []);

  const handleDisconnect = useCallback(() => {
    setStarted(false);
    setFullscreenEnabled(false);
    setScreenKeysCaptured(false);
    if (canUseSystemShortcutCapture) {
      systemShortcutsRef.current = false;
      setSystemShortcutsCaptured(false);
      void setSystemShortcutCapture(false);
    }
    setStageStatus(INITIAL_STAGE_STATUS);
  }, [canUseSystemShortcutCapture, setFullscreenEnabled]);

  const handleToggleAudio = useCallback(() => {
    const next = !audioEnabled;
    if (next) {
      // Synchronously create/resume WebAudio AudioContext on user gesture.
      audioUnlockRef.current?.();
    }
    setAudioEnabled(next);
    flashNote(next ? copy.screenAudioEnabledNote : copy.screenAudioMutedNote);
  }, [audioEnabled, copy.screenAudioEnabledNote, copy.screenAudioMutedNote, flashNote]);

  const handleRegisterAudioUnlock = useCallback((unlock: (() => void) | undefined) => {
    audioUnlockRef.current = unlock;
  }, []);

  const handleToggleSystemShortcutCapture = useCallback(async () => {
    const wanted = !systemShortcutsCaptured;
    const applied = await applySystemShortcutCapture(wanted);
    if (wanted) {
      flashNote(
        applied
          ? copy.screenSystemShortcutCapturedOn
          : copy.screenSystemShortcutUnavailable,
      );
    } else {
      flashNote(copy.screenSystemShortcutCapturedOff);
    }
  }, [
    applySystemShortcutCapture,
    copy.screenSystemShortcutCapturedOff,
    copy.screenSystemShortcutCapturedOn,
    copy.screenSystemShortcutUnavailable,
    flashNote,
    systemShortcutsCaptured,
  ]);

  const handleDropUpload = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      if (!connection || !online) {
        flashNote(copy.screenOfflineTitle);
        showToast({
          id: "screen-upload",
          message: copy.screenOfflineTitle,
          tone: "waiting",
        });
        return;
      }
      try {
        const res = await uploadDroppedFilesToScreen({
          connection,
          files,
          remoteHome: machineInfo?.home,
          remotePlatform,
          onProgress: ({ index, total, fileName }) => {
            setUploadBanner(copy.screenUploadProgress(index, total, fileName));
          },
        });
        setUploadBanner(undefined);
        if (res.skippedNames.length > 0 && res.uploadedPaths.length === 0 && res.failedErrors.length === 0) {
          const msg = copy.screenUploadTooLarge(res.skippedNames[0]!);
          flashNote(msg);
          showToast({ id: "screen-upload", message: msg, tone: "waiting" });
        } else if (res.failedErrors.length > 0 || res.skippedNames.length > 0) {
          const failedCount = res.failedErrors.length + res.skippedNames.length;
          if (res.uploadedPaths.length > 0) {
            const msg = copy.screenUploadPartialFailed(res.uploadedPaths.length, failedCount, res.dir);
            flashNote(msg);
            showToast({ id: "screen-upload", message: msg, tone: "waiting" });
          } else {
            const msg = copy.screenUploadFailed(
              res.failedErrors[0] ?? copy.screenUploadTooLarge(res.skippedNames[0]!),
            );
            flashNote(msg);
            showToast({ id: "screen-upload", message: msg, tone: "danger" });
          }
        } else if (res.uploadedPaths.length > 0) {
          const msg = copy.screenUploadComplete(res.uploadedPaths.length, res.dir);
          flashNote(msg);
          showToast({ id: "screen-upload", message: msg, tone: "ok" });
        }
      } catch (err) {
        setUploadBanner(undefined);
        const msg = copy.screenUploadFailed(err instanceof Error ? err.message : String(err));
        flashNote(msg);
        showToast({ id: "screen-upload", message: msg, tone: "danger" });
      }
    },
    [connection, copy, flashNote, machineInfo?.home, online, remotePlatform],
  );

  const handlePasteToRemote = useCallback(async () => {
    if (!connection) return;
    if (!navigator.clipboard?.readText) {
      flashNote(copy.screenClipboardFailed);
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        flashNote(copy.screenClipboardEmpty);
        return;
      }
      await connection.link.call("clipboard.write", {
        text: text.slice(0, 100_000),
      });
      flashNote(copy.screenClipboardSynced);
    } catch {
      flashNote(copy.screenClipboardFailed);
    }
  }, [connection, copy, flashNote]);

  const handleCopyFromRemote = useCallback(async () => {
    if (!connection) return;
    try {
      const res = await connection.link.call("clipboard.read", {});
      if (!res.text) {
        flashNote(copy.screenClipboardEmpty);
        return;
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(res.text);
      }
      flashNote(copy.screenClipboardSynced);
    } catch {
      flashNote(copy.screenClipboardFailed);
    }
  }, [connection, copy, flashNote]);

  const handleTogglePrivacy = useCallback(
    async (field: "curtain" | "lockOnDisconnect") => {
      if (!connection) return;
      const nextValue = !privacy[field];
      try {
        const res = await connection.link.call(
          "screen.privacy",
          field === "curtain"
            ? { curtain: nextValue }
            : { lockOnDisconnect: nextValue },
        );
        setPrivacy(res);
        if (field === "curtain") {
          flashNote(
            res.curtain
              ? copy.screenCurtainEnabledNote
              : copy.screenCurtainDisabledNote,
          );
        }
      } catch (err) {
        flashNote(err instanceof Error ? err.message : String(err));
      }
    },
    [connection, copy, flashNote, privacy],
  );

  const widthOptions = useMemo(
    () =>
      SCREEN_WIDTH_CHOICES.map((value) => ({
        value,
        label: copy.clarityChoices[value],
      })),
    [copy],
  );

  const fpsOptions = useMemo(
    () =>
      SCREEN_FPS_CHOICES.map((value) => ({
        value,
        label: copy.fpsChoices[value],
      })),
    [copy],
  );

  const codecOptions = useMemo(
    () =>
      SCREEN_CODEC_CHOICES.map((value) => ({
        value,
        label: copy.codecChoices[value],
      })),
    [copy],
  );

  const chromaOptions = useMemo(
    () =>
      SCREEN_CHROMA_CHOICES.map((value) => ({
        value,
        label: copy.chromaChoices[value],
      })),
    [copy],
  );

  const pacingOptions = useMemo(
    () =>
      SCREEN_PACING_CHOICES.map((value) => ({
        value,
        label: copy.pacingChoices[value],
      })),
    [copy],
  );

  const transportOptions = useMemo(
    () => [
      { value: "auto", label: copy.screenTransportAuto },
      { value: "compat", label: copy.screenTransportCompat },
    ],
    [copy],
  );

  const isWindowsRemote =
    remotePlatform === "win32" || remotePlatform === "windows";
  // Windows hardware H.264 MFTs run in deterministic 0-lookahead DisplayRemoting mode (~1-2ms),
  // whereas vendor HEVC MFTs on Windows laptops frequently add multi-frame reordering latency.
  const effectiveCodecChoice: ScreenCodecChoice =
    prefs.codec === "auto" && isWindowsRemote ? "h264" : prefs.codec;
  const codecShortBadge = effectiveCodecChoice === "auto" ? "HEVC" : "H.264";

  const needsPermission = accessState.data?.recording === false;
  const unsupportedHost = accessState.data?.supported === false;
  const canRenderStage =
    Boolean(connection && online) &&
    started &&
    !needsPermission &&
    !unsupportedHost;
  const stageActive = canRenderStage && isRouteActive && windowVisible;
  const heldComputerKey = canRenderStage ? connection?.computer.key : undefined;

  useEffect(() => {
    if (!heldComputerKey) return undefined;
    return engine.holdInteractiveSession(heldComputerKey);
  }, [heldComputerKey]);

  const controlDisabled =
    !started ||
    accessState.data?.control === false ||
    (stageStatus.live && !stageStatus.canControl);

  const controlLabel = !prefs.control
    ? copy.screenControlViewOnly
    : stageStatus.controlling
      ? copy.screenControlActive
      : stageStatus.controlRequested
        ? copy.screenControlRequesting
        : copy.screenControlActive;

  const renderToolbarActions = () => (
    <Toolbar
      label={copy.screenToolbarLabel}
      className="ls-remote-subbar__actions no-drag"
    >
      {stageStatus.displays.length > 1 ? (
        <Menu
          placement="bottom-end"
          label={copy.screenDisplayLabel}
          trigger={
            <Button size="sm" variant="ghost" leadingIcon="remote-screen">
              {stageStatus.displays.find((d) => d.index === selectedDisplay)
                ?.name ?? `${copy.screenDisplayLabel} ${selectedDisplay + 1}`}
            </Button>
          }
        >
          <MenuLabel>{copy.screenDisplayLabel}</MenuLabel>
          <MenuRadioGroup
            value={String(selectedDisplay)}
            onValueChange={(val) =>
              prefs.setComputerDisplay(computerKey, Number(val))
            }
          >
            {stageStatus.displays.map((entry) => (
              <MenuRadioItem key={entry.index} value={String(entry.index)}>
                {entry.name}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </Menu>
      ) : null}

      <Popover>
        <PopoverTrigger>
          <Button
            size="sm"
            variant="ghost"
            leadingIcon="sliders"
            aria-label={copy.screenQualityTitle}
          >
            {codecShortBadge}
          </Button>
        </PopoverTrigger>
        <PopoverContent
          placement="bottom-end"
          aria-label={copy.screenQualityTitle}
          className="ls-remote-popover-panel"
        >
          <h3 className="ls-remote-popover-panel__title">
            {copy.screenQualityTitle}
          </h3>

          <Select
            size="sm"
            fullWidth
            label={copy.screenClarityLabel}
            value={prefs.width}
            options={widthOptions}
            onValueChange={(val) => prefs.setWidth(val as ScreenWidthChoice)}
          />

          <Select
            size="sm"
            fullWidth
            label={copy.screenFpsLabel}
            value={prefs.maxFps}
            options={fpsOptions}
            onValueChange={(val) => prefs.setMaxFps(val as ScreenFpsChoice)}
          />

          <Select
            size="sm"
            fullWidth
            label={copy.screenCodecLabel}
            value={prefs.codec}
            options={codecOptions}
            onValueChange={(val) => prefs.setCodec(val as ScreenCodecChoice)}
          />

          {useNativeMetal ? (
            <Select
              size="sm"
              fullWidth
              label={copy.screenChromaLabel}
              value={prefs.chroma}
              options={chromaOptions}
              onValueChange={(val) => prefs.setChroma(val as ScreenChromaChoice)}
            />
          ) : null}

          <Select
            size="sm"
            fullWidth
            label={copy.screenMatchLabel}
            value={prefs.match ? "viewer" : "remote"}
            options={[
              { value: "viewer", label: copy.screenMatchViewer },
              { value: "remote", label: copy.screenMatchRemote },
            ]}
            onValueChange={(val) => prefs.setMatch(val === "viewer")}
          />

          {useNativeMetal ? (
            <Select
              size="sm"
              fullWidth
              label={copy.screenPacingLabel}
              value={prefs.pacing}
              options={pacingOptions}
              onValueChange={(val) =>
                prefs.setPacing(val as ScreenPacingChoice)
              }
            />
          ) : (
            <Select
              size="sm"
              fullWidth
              label={copy.screenTransportModeLabel}
              value={transportMode}
              options={transportOptions}
              onValueChange={(val) =>
                setTransportMode(val as ScreenTransportMode)
              }
            />
          )}

          {fallbackReason && canUseNativeMetal ? (
            <Button
              size="xs"
              variant="secondary"
              leadingIcon="refresh"
              onClick={handleRetryNativeMetal}
            >
              {copy.screenTryNativeAgain}
            </Button>
          ) : null}
        </PopoverContent>
      </Popover>

      <Menu
        placement="bottom-end"
        label={copy.screenToolsLabel}
        trigger={
          <IconButton
            size="icon-sm"
            variant={
              privacy.curtain || privacy.lockOnDisconnect || keysCaptured
                ? "subtle"
                : "ghost"
            }
            icon="clipboard"
            label={copy.screenToolsLabel}
          />
        }
      >
        <MenuItem
          icon="upload"
          disabled={!connection || !online}
          onSelect={() => void handlePasteToRemote()}
        >
          {copy.screenPasteToRemote}
        </MenuItem>
        <MenuItem
          icon="download"
          disabled={!connection || !online}
          onSelect={() => void handleCopyFromRemote()}
        >
          {copy.screenCopyFromRemote}
        </MenuItem>
        {started ? (
          <MenuItem icon="refresh" onSelect={handleReconnect}>
            {copy.screenReconnect}
          </MenuItem>
        ) : null}
        <MenuSeparator />
        <MenuCheckboxItem
          checked={keysCaptured}
          onCheckedChange={(checked) => {
            applyKeysCaptured(checked);
            flashNote(
              checked ? copy.screenKeysCapturedOn : copy.screenKeysCapturedOff,
            );
          }}
        >
          {copy.screenKeysCaptureLabel}
        </MenuCheckboxItem>
        {canUseSystemShortcutCapture ? (
          <MenuCheckboxItem
            checked={systemShortcutsCaptured}
            disabled={!started || !online || !connection}
            shortcut="⌃⌥⌘Esc"
            onCheckedChange={() => {
              void handleToggleSystemShortcutCapture();
            }}
          >
            {copy.screenSystemShortcutCaptureLabel}
          </MenuCheckboxItem>
        ) : null}
        {privacy.supported !== false ? (
          <>
            <MenuSeparator />
            <MenuLabel>{copy.screenPrivacySection}</MenuLabel>
            <MenuCheckboxItem
              checked={privacy.curtain}
              disabled={!connection || !online}
              onCheckedChange={() => void handleTogglePrivacy("curtain")}
            >
              {copy.screenPrivacyCurtain}
            </MenuCheckboxItem>
            <MenuCheckboxItem
              checked={privacy.lockOnDisconnect}
              disabled={!connection || !online}
              onCheckedChange={() =>
                void handleTogglePrivacy("lockOnDisconnect")
              }
            >
              {copy.screenLockOnDisconnect}
            </MenuCheckboxItem>
          </>
        ) : null}
      </Menu>

      <Popover>
        <PopoverTrigger>
          <IconButton
            size="icon-sm"
            icon="usage-meter"
            label={copy.screenTelemetryLabel}
          />
        </PopoverTrigger>
        <PopoverContent
          placement="bottom-end"
          aria-label={copy.screenTelemetryTitle}
          className="ls-remote-popover-panel"
        >
          <h3 className="ls-remote-popover-panel__title">
            {copy.screenTelemetryTitle}
          </h3>
          <RemoteTelemetryGrid
            store={telemetryStore}
            copy={copy}
            fallbackMaxFps={prefs.maxFps}
            codecShortBadge={codecShortBadge}
          />
        </PopoverContent>
      </Popover>

      {canUseSystemShortcutCapture ? (
        <Button
          size="sm"
          variant={systemShortcutsCaptured ? "secondary" : "ghost"}
          leadingIcon="command"
          aria-pressed={systemShortcutsCaptured}
          disabled={!started || !online || !connection}
          title={`${copy.screenSystemShortcutCaptureLabel} · ${copy.screenSystemShortcutEscapeHint}`}
          onClick={() => {
            void handleToggleSystemShortcutCapture();
          }}
        >
          <span>
            {systemShortcutsCaptured
              ? copy.screenSystemShortcutEscapeHint
              : copy.screenSystemShortcutCaptureLabel}
          </span>
        </Button>
      ) : null}

      <IconButton
        size="icon-sm"
        variant={audioEnabled ? "subtle" : "ghost"}
        icon={audioEnabled ? "volume-2" : "volume-x"}
        aria-pressed={audioEnabled}
        label={audioEnabled ? copy.screenAudioOn : copy.screenAudioMuted}
        disabled={!started || !online || !connection || stageStatus.audioAvailable === false}
        onClick={handleToggleAudio}
      />

      {liveSupported ? (
        <LiveToolbarButton
          active={liveActive}
          disabled={!started || !online || !connection}
          onClick={handleToggleLive}
        />
      ) : null}

      <Button
        size="sm"
        variant={prefs.control ? "secondary" : "ghost"}
        aria-pressed={prefs.control}
        disabled={controlDisabled}
        disabledReason={copy.screenControlUnavailableReason}
        onClick={() => prefs.setControl(!prefs.control)}
      >
        <StatusDot
          tone={
            !prefs.control
              ? "idle"
              : stageStatus.controlling
                ? "ok"
                : "waiting"
          }
          size="sm"
        />
        <span>{controlLabel}</span>
      </Button>

      {started && !stageStatus.live ? (
        <IconButton
          size="icon-sm"
          icon="refresh"
          label={copy.screenReconnect}
          onClick={handleReconnect}
        />
      ) : null}

      {fullscreen ? (
        <Button
          size="sm"
          variant="secondary"
          leadingIcon="minimize"
          aria-label={copy.screenFullscreenExit}
          title={`${copy.screenFullscreenExit} (${fullscreenShortcut})`}
          onClick={() => setFullscreenEnabled(false)}
        >
          <span>{copy.screenFullscreenExit}</span>
        </Button>
      ) : (
        <IconButton
          size="icon-sm"
          icon="maximize"
          label={copy.screenFullscreenEnter}
          shortcut={fullscreenShortcut}
          onClick={() => setFullscreenEnabled(true)}
        />
      )}

      {started ? (
        <IconButton
          size="icon-sm"
          variant="danger-ghost"
          icon="stop-square"
          label={copy.screenDisconnect}
          onClick={handleDisconnect}
        />
      ) : (
        <Button
          size="sm"
          variant="primary"
          leadingIcon="play"
          disabled={!online || !connection}
          disabledReason={!online ? copy.screenOfflineTitle : undefined}
          onClick={() => setStarted(true)}
        >
          {copy.screenStart}
        </Button>
      )}
    </Toolbar>
  );

  const stageNotice =
    uploadBanner ??
    transientNote ??
    (stageStatus.notice ? localizeRemoteMessage(stageStatus.notice) : undefined) ??
    // The reason, not a guess: a decoder or a sender can fail as well as the network.
    (fallbackReason && stageStatus.live ? copy.screenFallbackBanner + localizeRemoteMessage(fallbackReason) : undefined);

  useEffect(() => {
    if (useNativeMetal) notifyOverlayLayout();
  }, [dragOverUpload, stageNotice, useNativeMetal]);

  const nativeOwnsFullscreenHud =
    isMacClient && useNativeMetal && canRenderStage && stageStatus.phase !== "error";

  return (
    <section
      aria-label={`${displayName} · ${copy.fullDesktop}`}
      data-fullscreen-stage={fullscreen ? "true" : undefined}
      className="ls-remote-workspace"
      onPointerMove={(event) => {
        if (!fullscreen || nativeOwnsFullscreenHud) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const relY = event.clientY - rect.top;
        const distFromCenter = Math.abs(event.clientX - (rect.left + rect.width / 2));
        if (relY >= 0 && relY <= 18 && distFromCenter <= 140) {
          clearTimeout(dockHideTimerRef.current);
          setFullscreenDockRevealed(true);
        } else if (fullscreenDockRevealed && !dockHoveredRef.current && !hasOpenOverlay()) {
          scheduleDockCollapse(420);
        }
      }}
    >
      {!fullscreen ? (
        <div
          role="region"
          aria-label={copy.screenToolbarLabel}
          data-standalone-chrome={standaloneChrome ? "true" : undefined}
          data-sidebar-hidden={sidebarHidden ? "true" : undefined}
          className={
            standaloneChrome
              ? "ls-remote-subbar chrome-bar app-drag"
              : "ls-remote-subbar chrome-bar"
          }
        >
          <div className="ls-remote-subbar__lead no-drag">
            {sidebarHidden ? (
              <IconButton
                size="icon-sm"
                icon="sidebar-toggle"
                label={t("desktop.toggleSidebar")}
                shortcut="Mod+B"
                onClick={() => routerStore.getState().toggleSidebar()}
              />
            ) : null}
            <IconButton
              size="icon-sm"
              icon="arrow-left"
              label={copy.navBack}
              shortcut="Mod+["
              disabled={!canGoBack}
              onClick={() => routerStore.getState().back()}
            />
            <IconButton
              size="icon-sm"
              icon="arrow-right"
              label={copy.navForward}
              shortcut="Mod+]"
              disabled={!canGoForward}
              onClick={() => routerStore.getState().forward()}
            />
            <span className="ls-remote-subbar__title">
              <DesktopIcon name="remote-screen" size="sm" />
              <span>{copy.screenHeaderTitle}</span>
            </span>
            <span className="ls-remote-subbar__computer ls-remote-subbar__computer--always">
              <StatusDot tone={statusTone} size="sm" />
              <span className="ls-remote-subbar__computer-name">
                {displayName}
              </span>
            </span>
            {started && stageStatus.live ? (
              <RemoteSubbarMeta store={telemetryStore} copy={copy} />
            ) : null}
          </div>

          {renderToolbarActions()}
        </div>
      ) : !nativeOwnsFullscreenHud ? (
        <div
          data-revealed={fullscreenDockRevealed ? "true" : undefined}
          className="ls-screen-fullscreen-dock"
        >
          <button
            type="button"
            className="ls-screen-fullscreen-handle"
            aria-label={copy.screenFullscreenExit}
            title={`${copy.screenFullscreenExit} (${fullscreenShortcut})`}
            onPointerEnter={() => {
              dockHoveredRef.current = true;
              clearTimeout(dockHideTimerRef.current);
              setFullscreenDockRevealed(true);
            }}
            onPointerLeave={() => {
              dockHoveredRef.current = false;
              scheduleDockCollapse(320);
            }}
            onClick={() => {
              if (fullscreenDockRevealed) {
                setFullscreenEnabled(false);
              } else {
                setFullscreenDockRevealed(true);
              }
            }}
          >
            <DesktopIcon name="minimize" size="xs" />
            <span>{copy.screenFullscreenExit}</span>
            <DesktopIcon name="chevron-down" size="xs" />
          </button>
          <div
            className="ls-screen-fullscreen-bar"
            onPointerEnter={() => {
              dockHoveredRef.current = true;
              clearTimeout(dockHideTimerRef.current);
              setFullscreenDockRevealed(true);
            }}
            onPointerLeave={() => {
              dockHoveredRef.current = false;
              scheduleDockCollapse(320);
            }}
          >
            <span className="ls-remote-subbar__computer ls-remote-subbar__computer--always">
              <DesktopIcon name={platformIcon} size="xs" />
              <span className="ls-remote-subbar__computer-name">
                {displayName}
              </span>
            </span>
            {renderToolbarActions()}
          </div>
        </div>
      ) : null}

      <div
        className="ls-screen-stage-shell"
        onDragEnter={(event) => {
          if (!hasFilesInTransfer(event.dataTransfer)) return;
          event.preventDefault();
          dragDepthRef.current += 1;
          setDragOverUpload(true);
        }}
        onDragOver={(event) => {
          if (!hasFilesInTransfer(event.dataTransfer)) return;
          event.preventDefault();
          if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
          if (!dragOverUpload) setDragOverUpload(true);
        }}
        onDragLeave={() => {
          if (!dragOverUpload) return;
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) {
            setDragOverUpload(false);
          }
        }}
        onDrop={(event) => {
          dragDepthRef.current = 0;
          setDragOverUpload(false);
          const files = Array.from(event.dataTransfer?.files ?? []);
          if (files.length === 0) return;
          event.preventDefault();
          void handleDropUpload(files);
        }}
      >
        {canRenderStage && connection ? (
          useNativeMetal ? (
            <NativeMetalStage
              key={computerKey}
              link={connection.link}
              streams={connection.streams}
              active={stageActive}
              fullscreen={fullscreen}
              display={selectedDisplay}
              widthChoice={prefs.width}
              fpsChoice={prefs.maxFps}
              codecChoice={effectiveCodecChoice}
              chromaChoice={prefs.chroma}
              matchResolution={prefs.match}
              pacingChoice={prefs.pacing}
              transportMode={transportMode}
              controlWanted={prefs.control}
              audioEnabled={audioEnabled}
              remotePlatform={remotePlatform}
              fastRelay={rememberedFastRelay}
              revision={revision}
              onDisplayChange={handleDisplayChange}
              onRouteHintChange={handleRouteHintChange}
              onExitFullScreen={() => setFullscreenEnabled(false)}
              onHudAction={(action) => {
                if (action === "toggleControl") prefs.setControl(!prefs.control);
                else if (action === "toggleAudio") handleToggleAudio();
                else if (action === "reconnect") handleReconnect();
                else if (action === "disconnect") handleDisconnect();
                else if (action === "toggleLive") handleToggleLive();
                else if (action === "liveBargeIn") void liveController.emergencyStop();
              }}
              onStatusChange={handleStageStatusChange}
              onTelemetryChange={handleTelemetryChange}
              onFallback={handleStageFallback}
              liveController={liveController}
            />
          ) : (
            <WebRtcScreenStage
              key={computerKey}
              link={connection.link}
              streams={connection.streams}
              active={stageActive}
              fullscreen={fullscreen}
              display={selectedDisplay}
              widthChoice={prefs.width}
              fpsChoice={prefs.maxFps}
              codecChoice={effectiveCodecChoice}
              chromaChoice={prefs.chroma}
              matchResolution={prefs.match}
              pacingChoice={prefs.pacing}
              transportMode={transportMode}
              controlWanted={prefs.control}
              audioEnabled={audioEnabled}
              remotePlatform={remotePlatform}
              fastRelay={rememberedFastRelay}
              revision={revision}
              onDisplayChange={handleDisplayChange}
              onRouteHintChange={handleRouteHintChange}
              onExitFullScreen={() => setFullscreenEnabled(false)}
              onHudAction={(action) => {
                if (action === "toggleControl") prefs.setControl(!prefs.control);
                else if (action === "toggleAudio") handleToggleAudio();
                else if (action === "reconnect") handleReconnect();
                else if (action === "disconnect") handleDisconnect();
                else if (action === "toggleLive") handleToggleLive();
                else if (action === "liveBargeIn") void liveController.emergencyStop();
              }}
              onStatusChange={handleStageStatusChange}
              onRegisterAudioUnlock={handleRegisterAudioUnlock}
              liveController={liveController}
            />
          )
        ) : null}

        {!online || !connection ? (
          <div role="status" className="ls-screen-overlay-card">
            <span className="ls-screen-overlay-card__icon" aria-hidden="true">
              <DesktopIcon name={platformIcon} size="lg" />
            </span>
            <h3 className="ls-screen-overlay-card__title">
              {copy.screenOfflineTitle}
            </h3>
            <p className="ls-screen-overlay-card__desc">
              {copy.screenOfflineDesc}
            </p>
            {fullscreen ? (
              <div className="ls-screen-overlay-card__actions">
                <Button
                  size="sm"
                  variant="secondary"
                  leadingIcon="minimize"
                  onClick={() => setFullscreenEnabled(false)}
                >
                  {copy.screenFullscreenExit}
                </Button>
              </div>
            ) : null}
          </div>
        ) : unsupportedHost ? (
          <div role="status" className="ls-screen-overlay-card">
            <span className="ls-screen-overlay-card__icon" aria-hidden="true">
              <DesktopIcon name="alert-circle" size="lg" />
            </span>
            <h3 className="ls-screen-overlay-card__title">
              {copy.screenUnsupportedTitle}
            </h3>
            <p className="ls-screen-overlay-card__desc">
              {accessState.data?.problem ?? copy.screenUnsupportedDesc}
            </p>
            <div className="ls-screen-overlay-card__actions">
              <Button
                size="sm"
                variant="secondary"
                loading={accessState.loading}
                onClick={() => void refreshAccess(false)}
              >
                {copy.screenReconnect}
              </Button>
              {fullscreen ? (
                <Button
                  size="sm"
                  variant="secondary"
                  leadingIcon="minimize"
                  onClick={() => setFullscreenEnabled(false)}
                >
                  {copy.screenFullscreenExit}
                </Button>
              ) : null}
            </div>
          </div>
        ) : needsPermission ? (
          <div role="alert" className="ls-screen-overlay-card">
            <span className="ls-screen-overlay-card__icon" aria-hidden="true">
              <DesktopIcon name="approval-pending" size="lg" />
            </span>
            <h3 className="ls-screen-overlay-card__title">
              {copy.screenPermissionTitle}
            </h3>
            <p className="ls-screen-overlay-card__desc">
              {accessState.data?.problem ?? copy.screenPermissionDesc}
            </p>
            <div className="ls-screen-overlay-card__actions">
              <Button
                size="sm"
                variant="primary"
                loading={askingAccess}
                onClick={() => void refreshAccess(true)}
              >
                {copy.fusionCheckPermissions}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                loading={accessState.loading}
                onClick={() => void refreshAccess(false)}
              >
                {copy.screenReconnect}
              </Button>
              {fullscreen ? (
                <Button
                  size="sm"
                  variant="secondary"
                  leadingIcon="minimize"
                  onClick={() => setFullscreenEnabled(false)}
                >
                  {copy.screenFullscreenExit}
                </Button>
              ) : null}
            </div>
          </div>
        ) : !started ? (
          <div className="ls-screen-overlay-card">
            <span className="ls-screen-overlay-card__icon" aria-hidden="true">
              <DesktopIcon name="remote-screen" size="lg" />
            </span>
            <h3 className="ls-screen-overlay-card__title">
              {copy.screenReadyTitle}
            </h3>
            <p className="ls-screen-overlay-card__desc">
              {copy.screenReadyDesc}
            </p>
            <div className="ls-screen-overlay-card__actions">
              <Button
                size="sm"
                variant="primary"
                leadingIcon="play"
                onClick={() => setStarted(true)}
              >
                {copy.screenStart}
              </Button>
              {fullscreen ? (
                <Button
                  size="sm"
                  variant="secondary"
                  leadingIcon="minimize"
                  onClick={() => setFullscreenEnabled(false)}
                >
                  {copy.screenFullscreenExit}
                </Button>
              ) : null}
            </div>
          </div>
        ) : stageStatus.phase === "error" ? (
          <div role="alert" className="ls-screen-overlay-card">
            <span className="ls-screen-overlay-card__icon" aria-hidden="true">
              <DesktopIcon
                name={
                  stageStatus.idle
                    ? "clock"
                    : stageStatus.taken
                      ? "remote-screen"
                      : "alert-triangle"
                }
                size="lg"
              />
            </span>
            <h3 className="ls-screen-overlay-card__title">
              {stageStatus.idle
                ? copy.screenIdlePausedTitle
                : stageStatus.taken
                  ? copy.screenTakenTitle
                  : copy.screenErrorTitle}
            </h3>
            <p className="ls-screen-overlay-card__desc">
              {stageStatus.idle
                ? copy.screenIdlePausedDesc
                : stageStatus.taken
                  ? copy.screenTakenDesc
                  : stageStatus.error
                    ? localizeRemoteMessage(stageStatus.error)
                    : copy.screenConnectingDesc}
            </p>
            <div className="ls-screen-overlay-card__actions">
              <Button
                size="sm"
                variant="primary"
                leadingIcon="refresh"
                onClick={handleReconnect}
              >
                {copy.screenReconnect}
              </Button>
              {fullscreen ? (
                <Button
                  size="sm"
                  variant="secondary"
                  leadingIcon="minimize"
                  onClick={() => setFullscreenEnabled(false)}
                >
                  {copy.screenFullscreenExit}
                </Button>
              ) : null}
            </div>
          </div>
        ) : !stageStatus.live ? (
          <div role="status" className="ls-screen-overlay-card">
            <span className="ls-screen-overlay-card__icon" aria-hidden="true">
              <DesktopIcon name="spinner" size="lg" />
            </span>
            <h3 className="ls-screen-overlay-card__title">
              {stageStatus.phase === "retrying"
                ? copy.screenRetryingTitle
                : copy.screenConnectingTitle}
            </h3>
            <p className="ls-screen-overlay-card__desc">
              {copy.screenConnectingDesc}
            </p>
            {fullscreen ? (
              <div className="ls-screen-overlay-card__actions">
                <Button
                  size="sm"
                  variant="secondary"
                  leadingIcon="minimize"
                  onClick={() => setFullscreenEnabled(false)}
                >
                  {copy.screenFullscreenExit}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        {dragOverUpload ? (
          <div
            role="status"
            className="ls-screen-drop-overlay"
            data-native-overlay={useNativeMetal ? "" : undefined}
          >
            <DesktopIcon name="upload" size="lg" />
            <strong>{copy.screenDropUploadTitle}</strong>
            <span>{copy.screenDropUploadDesc}</span>
          </div>
        ) : null}

        {stageNotice ? (
          <div
            role="status"
            className="ls-screen-stage-notice"
            // Over the Mac's native picture, which would otherwise cover it.
            data-native-overlay={useNativeMetal ? "" : undefined}
          >
            <span>{stageNotice}</span>
          </div>
        ) : null}

        {!(fullscreen && nativeOwnsFullscreenHud) ? (
          <LiveHud
            controller={liveController}
            useNativeMetal={useNativeMetal}
            levelSetterRef={liveLevelSetterRef}
          />
        ) : null}
      </div>
    </section>
  );
}
