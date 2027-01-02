import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from "react";
import {
  DESKTOP_DISPLAY_EVENT,
  DESKTOP_NATIVE_SCREEN_EVENT,
  getDesktopDisplayFps,
  getNativeViewerEngine,
} from "../../bridge/desktop-bridge";
import {
  getOpenOverlayRects,
  hasOpenOverlay,
  hasUnmeasuredOpenSelectPicker,
  subscribeOpenOverlay,
  useHasOpenOverlay,
} from "../../bridge/top-layer-registry";
import {
  CAPABILITIES_WAIT_MS,
  PAUSE_ACK_MS,
  RETRIES_EARNED_MS,
  SCREEN_IDLE,
  SCREEN_TAKEN,
  WIDEST_SCREEN,
  autoScreenWidth,
  effectiveNativeScreenRect,
  evaluateNativeScreenFailure,
  isScreenFailureCode,
  nativeScreenQuery,
  parseNativeScreenFailure,
  postNativeLiveBargeIn,
  postNativeLiveVoice,
  postNativeScreen,
  screenRate,
  screenSignal,
  viewerScreenMatch,
  targetChanged,
  type NativeScreenEvent,
  type NativeScreenStatus,
  type NativeScreenTarget,
  type ScreenFailureCode,
  type ScreenFailureReason,
} from "../../core/screen-client";
import { isLiveSessionActive } from "../../core/live-store";
import { liveOverlayItemSchema } from "@linkshell/wire";
import { openWebSocket } from "../../core/transport";
import type { RemoteTelemetrySnapshot, ScreenDisplayInfo, SharedStageProps } from "./stage-types";

function sameStructuralNativeStatus(
  a: NativeScreenStatus,
  b: NativeScreenStatus,
): boolean {
  return (
    a.live === b.live &&
    a.control === b.control &&
    a.controlRequested === b.controlRequested &&
    a.controlError === b.controlError &&
    a.audioAvailable === b.audioAvailable &&
    a.audioMuted === b.audioMuted &&
    a.renderer === b.renderer &&
    a.transport === b.transport &&
    a.hardware === b.hardware &&
    a.width === b.width &&
    a.height === b.height &&
    a.codec === b.codec &&
    a.chroma === b.chroma &&
    a.path === b.path &&
    a.relayed === b.relayed &&
    a.displayFps === b.displayFps &&
    a.pacing === b.pacing
  );
}

function stripFastTelemetry(status: NativeScreenStatus): NativeScreenStatus {
  const {
    fps: _fps,
    bitrateMbps: _bitrateMbps,
    rttMs: _rttMs,
    fecRecovered: _fecRecovered,
    ltrRecoveries: _ltrRecoveries,
    ...structural
  } = status;
  return structural;
}

function buildNativeTelemetrySnapshot(
  status: NativeScreenStatus,
  codecChoice: SharedStageProps["codecChoice"],
  displayFps: number | undefined,
): RemoteTelemetrySnapshot {
  return {
    engine: status.renderer === "DXGI" ? "dxgi" : "metal",
    transport: status.transport,
    path:
      status.relayed === true && status.path !== "socket"
        ? "relay"
        : (status.path ??
          (status.relayed === false ? "direct" : undefined)),
    width: status.width,
    height: status.height,
    fps: status.fps,
    codec: status.codec || (codecChoice === "auto" ? "HEVC" : "H.264"),
    chroma: status.chroma,
    bitrateMbps: status.bitrateMbps,
    rttMs: status.rttMs,
    hardware: status.hardware ?? true,
    displayFps,
    fecRecovered: status.fecRecovered,
    ltrRecoveries: status.ltrRecoveries,
  };
}

interface LiveNativeSession {
  apply(next: NativeScreenTarget): void;
  setAudio(enabled: boolean): void;
}

function errorMessageOf(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  return String(reason || "原生屏幕连接失败");
}

function isScreenFailureReason(value: unknown): value is ScreenFailureReason {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<ScreenFailureReason>;
  return (
    isScreenFailureCode(candidate.code) &&
    typeof candidate.recoverable === "boolean" &&
    typeof candidate.message === "string"
  );
}

function toScreenFailureReason(reason: unknown): ScreenFailureReason {
  if (isScreenFailureReason(reason)) return reason;
  if (reason && typeof reason === "object" && !(reason instanceof Error)) {
    const payload = reason as {
      error?: string;
      message?: string;
      code?: unknown;
      recoverable?: unknown;
      fallbackImmediately?: unknown;
    };
    return parseNativeScreenFailure(payload);
  }
  return parseNativeScreenFailure({ message: errorMessageOf(reason) });
}

/**
 * macOS Native Metal Stage (`DesktopScreenSurface` / AppKit `ScreenClip` + `CAMetalLayer`).
 * Subscribes to `TopLayerRegistry` (`useHasOpenOverlay`): every open `<dialog>`, `[popover]`,
 * `[data-native-overlay]`, or measured customizable `<select>` picker (`::picker(select)`) is cut
 * out of the Metal layer (`holes`) so it shows and takes its clicks while the picture stays live
 * around it; an unmeasurable open `<select>` picker collapses the rect to `0×0` until it closes.
 */
/** Last known display refresh rate reported by NativeScreen, reused across mounts to prevent 60 Hz startup mismatch. */
let cachedNativeDisplayFps: number | undefined;

export function NativeMetalStage({
  link,
  streams,
  active,
  fullscreen,
  display,
  widthChoice,
  fpsChoice,
  codecChoice,
  chromaChoice = "auto",
  matchResolution,
  pacingChoice,
  controlWanted,
  audioEnabled = false,
  fastRelay = false,
  revision,
  onDisplayChange,
  onRouteHintChange,
  onExitFullScreen,
  onHudAction,
  onStatusChange,
  onTelemetryChange,
  onFallback,
  liveController,
}: SharedStageProps): JSX.Element {
  const hasOverlay = useHasOpenOverlay();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const sessionIdRef = useRef<string | undefined>(undefined);
  const liveSessionRef = useRef<LiveNativeSession | undefined>(undefined);
  const retriesRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastLayoutJsonRef = useRef("");

  const [internalRetryNonce, setInternalRetryNonce] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [dormant, setDormant] = useState(false);
  const [fittedWidth, setFittedWidth] = useState<string | undefined>(undefined);
  const [displayFps, setDisplayFps] = useState<number | undefined>(
    () => getDesktopDisplayFps() ?? cachedNativeDisplayFps,
  );
  const [displays, setDisplays] = useState<ScreenDisplayInfo[]>([]);
  const [nativeStatus, setNativeStatus] = useState<NativeScreenStatus>({});
  const latestTelemetryRef = useRef<RemoteTelemetrySnapshot>(
    buildNativeTelemetrySnapshot({}, codecChoice, displayFps),
  );
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [failureCode, setFailureCode] = useState<ScreenFailureCode | undefined>(undefined);

  const pictureAspect =
    typeof nativeStatus.width === "number" &&
    nativeStatus.width > 0 &&
    typeof nativeStatus.height === "number" &&
    nativeStatus.height > 0
      ? nativeStatus.width / nativeStatus.height
      : undefined;
  const pictureAspectRef = useRef<number | undefined>(pictureAspect);
  pictureAspectRef.current = pictureAspect;

  const effectiveWidth =
    widthChoice === "auto" ? (fittedWidth ?? "1920") : widthChoice;
  const effectiveMaxFps = screenRate(fpsChoice, displayFps);
  const smooth = pacingChoice === "smooth";
  const smoothRef = useRef(smooth);
  smoothRef.current = smooth;
  const audioEnabledRef = useRef(audioEnabled);
  audioEnabledRef.current = audioEnabled;

  const desiredTargetRef = useRef<NativeScreenTarget>({
    display,
    width: effectiveWidth,
    maxFps: effectiveMaxFps,
    paused: !active,
  });
  desiredTargetRef.current = {
    display,
    width: effectiveWidth,
    maxFps: effectiveMaxFps,
    paused: !active,
  };

  const fastRelayRef = useRef(fastRelay);
  fastRelayRef.current = fastRelay;

  const callbacksRef = useRef({
    onDisplayChange,
    onRouteHintChange,
    onExitFullScreen,
    onHudAction,
    onTelemetryChange,
    onFallback,
    liveController,
    codecChoice,
    displayFps,
    autoWidth: widthChoice === "auto",
    hasOverlay,
    fullscreen,
    controlWanted,
  });
  callbacksRef.current = {
    onDisplayChange,
    onRouteHintChange,
    onExitFullScreen,
    onHudAction,
    onTelemetryChange,
    onFallback,
    liveController,
    codecChoice,
    displayFps,
    autoWidth: widthChoice === "auto",
    hasOverlay,
    fullscreen,
    controlWanted,
  };

  const computeStageRect = useCallback((overlayOpen: boolean) => {
    const el = stageRef.current;
    if (!el) return { x: 0, y: 0, width: 0, height: 0 };
    const bounds = el.getBoundingClientRect();
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    return effectiveNativeScreenRect(
      {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
      },
      overlayOpen,
      dpr,
    );
  }, []);

  const pushLayout = useCallback(
    (overlayOpen: boolean) => {
      const id = sessionIdRef.current;
      if (!id) return;
      const holes = getOpenOverlayRects();
      const rect = hasUnmeasuredOpenSelectPicker()
        ? { x: 0, y: 0, width: 0, height: 0 }
        : computeStageRect(overlayOpen);
      const payload = { rect, holes, overlayOpen };
      const serialized = JSON.stringify(payload);
      if (serialized === lastLayoutJsonRef.current) return;
      lastLayoutJsonRef.current = serialized;
      postNativeScreen(id, "layout", payload);
    },
    [computeStageRect],
  );

  // Immediately sync native Metal rect + CAShapeLayer cutout holes whenever TopLayerRegistry state or geometry changes.
  useEffect(() => {
    pushLayout(hasOverlay);
  }, [hasOverlay, pushLayout]);

  useEffect(() => {
    return subscribeOpenOverlay(() => {
      pushLayout(hasOpenOverlay());
    });
  }, [pushLayout]);

  const stageActiveRef = useRef(active);
  stageActiveRef.current = active;
  // Window scroll/resize are not followed while paused; catch up on the way back.
  useEffect(() => {
    if (active) pushLayout(hasOpenOverlay());
  }, [active, pushLayout]);

  // Keep displayFps synchronized when the Electron window moves across displays or refresh rate changes.
  useEffect(() => {
    const onDisplayChanged = (event: Event) => {
      const next = (event as CustomEvent<{ displayFps?: unknown }>).detail?.displayFps;
      if (typeof next === "number" && Number.isFinite(next) && next > 0) {
        const rounded = Math.round(next);
        cachedNativeDisplayFps = rounded;
        setDisplayFps(rounded);
      }
    };
    window.addEventListener(DESKTOP_DISPLAY_EVENT, onDisplayChanged);
    return () => window.removeEventListener(DESKTOP_DISPLAY_EVENT, onDisplayChanged);
  }, []);

  // Forward pacing toggle in-band without restarting the WebRTC / Metal session.
  useEffect(() => {
    if (sessionIdRef.current) {
      postNativeScreen(sessionIdRef.current, "pacing", { smooth });
    }
  }, [smooth]);

  // Forward window fullscreen transitions to native Metal surface.
  useEffect(() => {
    if (sessionIdRef.current) {
      postNativeScreen(sessionIdRef.current, "fullscreen", {
        enabled: fullscreen,
      });
    }
  }, [fullscreen]);

  // Forward control toggle to native Metal surface.
  useEffect(() => {
    if (sessionIdRef.current) {
      postNativeScreen(sessionIdRef.current, "control", {
        enabled: controlWanted,
      });
    }
  }, [controlWanted]);

  // Forward audio mute/unmute to native Metal receiver and Host stream socket.
  useEffect(() => {
    if (sessionIdRef.current) {
      liveSessionRef.current?.setAudio(audioEnabled);
    }
  }, [audioEnabled]);

  // Forward Live voice state & emergency barge-in hints to macOS native screen receiver.
  useEffect(() => {
    if (!liveController) return undefined;
    const syncVoice = (hint: { active: boolean; mode: "handsfree" | "ptt"; talking: boolean }) => {
      if (sessionIdRef.current) {
        postNativeLiveVoice(sessionIdRef.current, {
          enabled: hint.active,
          mode: hint.mode,
          talking: hint.talking,
        });
      }
    };
    const initial = liveController.getState();
    const initialActive = isLiveSessionActive(initial.state) && initial.voiceEnabled && !initial.micMuted;
    syncVoice({
      active: initialActive,
      mode: initial.voiceMode,
      talking: initialActive && (initial.voiceMode === "handsfree" || initial.pttPressed),
    });
    let lastEpoch = initial.minAcceptedEpoch;
    const unsubVoice = liveController.subscribeVoiceHint(syncVoice);
    const unsubStore = liveController.subscribe(() => {
      const s = liveController.getState();
      if (s.state === "emergency_stop" && s.minAcceptedEpoch > lastEpoch && sessionIdRef.current) {
        lastEpoch = s.minAcceptedEpoch;
        postNativeLiveBargeIn(sessionIdRef.current, { reason: "emergency_stop", epoch: lastEpoch });
      } else if (s.minAcceptedEpoch > lastEpoch) {
        lastEpoch = s.minAcceptedEpoch;
      }
    });
    return () => {
      unsubVoice();
      unsubStore();
    };
  }, [liveController]);

  // Reset retry counter when manual revision increments.
  useEffect(() => {
    retriesRef.current = 0;
    clearTimeout(retryTimerRef.current);
    setRetrying(false);
    setDormant(false);
  }, [revision]);

  // A retry scheduled by a session that is gone must not restart its successor.
  useEffect(
    () => () => {
      clearTimeout(retryTimerRef.current);
      clearTimeout(noticeTimerRef.current);
    },
    [],
  );

  // Measure initial stage width before starting the native session so `startTarget` and
  // `desiredTargetRef` match from frame 0, then debounce subsequent window resizes.
  useLayoutEffect(() => {
    if (widthChoice !== "auto" || !stageRef.current) return undefined;
    const node = stageRef.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const measure = () => {
      if (node.clientWidth > 0) {
        const dpr =
          typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
        setFittedWidth(
          autoScreenWidth(
            { width: node.clientWidth, height: node.clientHeight, ratio: dpr },
            pictureAspect,
            Number(effectiveMaxFps),
          ),
        );
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(measure, 350);
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [effectiveMaxFps, pictureAspect, widthChoice]);

  // Main Native Metal Session Lifecycle.
  useEffect(() => {
    if (dormant || !stageRef.current) return undefined;

    const id = crypto.randomUUID();
    sessionIdRef.current = id;
    lastLayoutJsonRef.current = "";

    let alive = true;
    let wasLive = false;
    let liveStatus: NativeScreenStatus = {};
    let socket: Awaited<ReturnType<typeof openWebSocket>> | undefined;
    let socketOpen = false;
    const outgoing: string[] = [];
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let earnedTimer: ReturnType<typeof setTimeout> | undefined;
    let capabilitiesTimer: ReturnType<typeof setTimeout> | undefined;
    let pauseTimer: ReturnType<typeof setTimeout> | undefined;

    const capabilities = { known: false, configure: false, pause: false };
    let requestId = 0;
    let awaitingPauseId: number | undefined;

    const startTarget: NativeScreenTarget = { ...desiredTargetRef.current };
    if (
      callbacksRef.current.autoWidth &&
      stageRef.current.clientWidth > 0
    ) {
      const dpr =
        typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      startTarget.width = autoScreenWidth(
        {
          width: stageRef.current.clientWidth,
          height: stageRef.current.clientHeight,
          ratio: dpr,
        },
        pictureAspectRef.current,
        Number(startTarget.maxFps),
      );
      desiredTargetRef.current = {
        ...desiredTargetRef.current,
        width: startTarget.width,
      };
    }
    let appliedTarget: NativeScreenTarget = { ...startTarget, paused: false };

    setNativeStatus({});
    const initialTelemetry = buildNativeTelemetrySnapshot(
      {},
      callbacksRef.current.codecChoice,
      callbacksRef.current.displayFps,
    );
    latestTelemetryRef.current = initialTelemetry;
    callbacksRef.current.onTelemetryChange?.(initialTelemetry);
    setError(undefined);
    setNotice(undefined);
    clearTimeout(noticeTimerRef.current);
    setFailureCode(undefined);

    const teardown = () => {
      if (!alive) return;
      alive = false;
      wasLive = false;
      clearTimeout(connectTimer);
      clearTimeout(earnedTimer);
      clearTimeout(capabilitiesTimer);
      clearTimeout(pauseTimer);
      socket?.close();
      postNativeScreen(id, "stop");
      if (sessionIdRef.current === id) sessionIdRef.current = undefined;
      if (liveSessionRef.current === sessionHandle) {
        liveSessionRef.current = undefined;
      }
    };

    const goDormant = () => {
      teardown();
      setDormant(true);
    };

    const fail = (reason: unknown) => {
      if (!alive) return;
      const failure = toScreenFailureReason(reason);
      const message = failure.message;
      teardown();
      liveStatus = {};
      setNativeStatus({});
      const clearedTelemetry = buildNativeTelemetrySnapshot(
        {},
        callbacksRef.current.codecChoice,
        callbacksRef.current.displayFps,
      );
      latestTelemetryRef.current = clearedTelemetry;
      callbacksRef.current.onTelemetryChange?.(clearedTelemetry);
      const policy = evaluateNativeScreenFailure(failure, {
        paused: desiredTargetRef.current.paused,
        retries: retriesRef.current,
        canFallBack: Boolean(callbacksRef.current.onFallback),
      });
      if (policy === "dormant") {
        setDormant(true);
        return;
      }
      if (policy === "retry") {
        retriesRef.current += 1;
        setRetrying(true);
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = setTimeout(() => {
          setInternalRetryNonce((n) => n + 1);
        }, 800 * retriesRef.current);
        return;
      }
      setRetrying(false);
      if (policy === "fallback" && callbacksRef.current.onFallback) {
        callbacksRef.current.onFallback(message);
        return;
      }
      setFailureCode(failure.code);
      setError(message);
    };

    const sendSignal = (payload: Record<string, unknown>) => {
      const encoded = JSON.stringify(payload);
      if (encoded.length > 262_144) {
        fail({
          code: "negotiation_failed",
          recoverable: false,
          message: "屏幕协商信息过大",
        });
        return;
      }
      if (socket && socketOpen) {
        socket.send(encoded);
      } else if (outgoing.length < 128) {
        outgoing.push(encoded);
      } else {
        fail({
          code: "transport_disconnected",
          recoverable: true,
          message: "屏幕连接未就绪，请重试",
        });
      }
    };

    const flushOutgoing = () => {
      if (!alive || !socket || !socketOpen) return;
      for (const frame of outgoing.splice(0)) {
        socket.send(frame);
      }
    };

    const sendConfigure = (next: NativeScreenTarget) => {
      requestId += 1;
      const message = {
        t: "screen.configure",
        requestId,
        display: next.display,
        width: next.width,
        maxFps: Number(next.maxFps),
        paused: next.paused,
      };
      postNativeScreen(id, "signal", { message });
      sendSignal(message);
      appliedTarget = { ...next };
      clearTimeout(pauseTimer);
      awaitingPauseId = next.paused ? requestId : undefined;
      if (next.paused) {
        pauseTimer = setTimeout(() => {
          if (awaitingPauseId !== undefined) goDormant();
        }, PAUSE_ACK_MS);
      }
    };

    const sessionHandle: LiveNativeSession = {
      apply(next) {
        if (!alive || !capabilities.known) return;
        const diff = targetChanged(appliedTarget, next);
        if (!capabilities.configure || (next.paused && !capabilities.pause)) {
          if (next.paused) goDormant();
          else if (diff.picture) setInternalRetryNonce((n) => n + 1);
          return;
        }
        if (diff.any) sendConfigure(next);
      },
      setAudio(enabled) {
        if (!alive) return;
        postNativeScreen(id, "audio", { muted: !enabled, enabled });
        sendSignal({ t: "audio", enabled });
      },
    };
    liveSessionRef.current = sessionHandle;

    let localRelayed = false;
    let remoteRelayed = false;
    let lastLocalPath: NativeScreenStatus["path"];

    const commitStatusUpdate = (
      nextPatch?: Partial<NativeScreenStatus>,
      recomputeRelay = false,
    ) => {
      const merged: NativeScreenStatus = nextPatch
        ? { ...liveStatus, ...nextPatch }
        : { ...liveStatus };
      if (recomputeRelay) {
        // Asymmetric TURN: keep "relay" active whenever either peer reports relaying through coturn.
        const effectiveRelayed = localRelayed || remoteRelayed;
        merged.relayed = effectiveRelayed;
        if (effectiveRelayed) {
          merged.path = "relay";
        } else if (nextPatch?.path !== undefined && nextPatch.path !== "relay") {
          merged.path = nextPatch.path;
        } else if (merged.path === "relay") {
          merged.path =
            lastLocalPath && lastLocalPath !== "relay" ? lastLocalPath : "direct";
        }
        if (merged.path === "relay" || merged.path === "direct" || merged.path === "lan") {
          callbacksRef.current.onRouteHintChange?.(
            merged.path === "relay" ? "relay" : "direct",
          );
        }
      }
      liveStatus = merged;
      // Push 1 Hz numeric telemetry directly without forcing React to re-render NativeMetalStage
      // or RemoteScreenWorkspace on every stats tick.
      const snapshot = buildNativeTelemetrySnapshot(
        merged,
        callbacksRef.current.codecChoice,
        typeof merged.displayFps === "number" && merged.displayFps > 0
          ? merged.displayFps
          : callbacksRef.current.displayFps,
      );
      latestTelemetryRef.current = snapshot;
      callbacksRef.current.onTelemetryChange?.(snapshot);
      const structural = stripFastTelemetry(merged);
      setNativeStatus((prev) =>
        sameStructuralNativeStatus(prev, structural) ? prev : structural,
      );
    };

    const applyCombinedPath = (nextPatch?: Partial<NativeScreenStatus>) => {
      commitStatusUpdate(nextPatch, true);
    };

    const onNativeEvent = (event: Event) => {
      const detail = (event as CustomEvent<NativeScreenEvent>).detail;
      if (!alive || detail?.id !== id) return;
      if (detail.type === "liveOverlay" && detail.overlay && callbacksRef.current.liveController) {
        const epoch = typeof detail.overlay.epoch === "number" ? detail.overlay.epoch : -1;
        const seq = typeof detail.overlay.seq === "number" ? detail.overlay.seq : -1;
        if (epoch >= 0 && seq >= 0 && Array.isArray(detail.overlay.items)) {
          const parsedItems = detail.overlay.items
            .map((raw) => liveOverlayItemSchema.safeParse(raw))
            .filter((r) => r.success)
            .map((r) => r.data);
          callbacksRef.current.liveController.ingestExternalOverlay({ epoch, seq, items: parsedItems });
        }
        return;
      }
      if (detail.type === "liveAudioFlush" && callbacksRef.current.liveController) {
        if (typeof detail.audioEpoch === "number" && Number.isFinite(detail.audioEpoch)) {
          callbacksRef.current.liveController.ingestExternalAudioFlush(detail.audioEpoch);
        }
        return;
      }
      if (detail.type === "liveBargeIn" && callbacksRef.current.liveController) {
        const rawReason = detail.reason;
        const reason = rawReason === "emergency_stop" ? "stop" : rawReason === "voice" ? "voice" : "human_input";
        void callbacksRef.current.liveController.bargeIn(reason);
        return;
      }
      if (detail.type === "liveVoice" && callbacksRef.current.liveController) {
        if (detail.mode === "handsfree" || detail.mode === "ptt") {
          callbacksRef.current.liveController.setVoiceMode(detail.mode);
        }
        return;
      }
      if (detail.type === "signal" && detail.message) {
        if (
          detail.message.t === "native.path" &&
          typeof detail.message.relayed === "boolean"
        ) {
          localRelayed = detail.message.relayed;
          applyCombinedPath();
        }
        sendSignal(detail.message);
      } else if (detail.type === "error") {
        fail(
          parseNativeScreenFailure({
            error: detail.error,
            code: detail.code,
            recoverable: detail.recoverable,
            fallbackImmediately: detail.fallbackImmediately,
          }),
        );
      } else if (detail.type === "status" && detail.status) {
        const next = detail.status;
        if (next.exitFullScreen === true) {
          callbacksRef.current.onExitFullScreen();
          return;
        }
        if (next.hudAction) {
          callbacksRef.current.onHudAction?.(next.hudAction);
          return;
        }
        if (typeof next.displayFps === "number" && next.displayFps > 0) {
          cachedNativeDisplayFps = next.displayFps;
          setDisplayFps(next.displayFps);
        }
        if (next.path !== undefined && next.path !== "relay") {
          lastLocalPath = next.path;
        }
        if (typeof next.relayed === "boolean") {
          localRelayed = next.relayed;
        } else if (next.path === "relay") {
          localRelayed = true;
        } else if (next.path === "lan" || next.path === "direct") {
          localRelayed = false;
        }
        if (
          localRelayed ||
          remoteRelayed ||
          next.relayed !== undefined ||
          next.path !== undefined
        ) {
          applyCombinedPath(next);
        } else {
          commitStatusUpdate(next, false);
        }
        // Edge-trigger `live`: NativeDirectReceiver emits `live: true` on every 1 Hz stats tick.
        // Re-running this block at 1 Hz would prevent `earnedTimer` from ever firing and spam
        // AppKit `"control"` IPC (forcing fullscreen NSVisualEffectView relayouts every 1.000s).
        if (next.live === true) {
          if (!wasLive) {
            wasLive = true;
            clearTimeout(connectTimer);
            setRetrying(false);
            clearTimeout(earnedTimer);
            earnedTimer = setTimeout(() => {
              retriesRef.current = 0;
            }, RETRIES_EARNED_MS);
            if (callbacksRef.current.controlWanted) {
              postNativeScreen(id, "control", { enabled: true });
            }
          }
        } else if (next.live === false) {
          wasLive = false;
        }
      }
    };

    window.addEventListener(DESKTOP_NATIVE_SCREEN_EVENT, onNativeEvent);

    const onStageResize = () => pushLayout(callbacksRef.current.hasOverlay);
    // Capture-phase scroll fires for every scrolling element in the window (a long conversation
    // included); measuring the stage and every overlay each time is wasted work. One push per
    // frame, and none while the stage is paused: hiding it already pushed its rect through the
    // ResizeObserver, overlays push their holes through `subscribeOpenOverlay`, and becoming
    // active pushes again.
    let windowLayoutFrame = 0;
    const onWindowLayout = () => {
      if (!stageActiveRef.current || windowLayoutFrame) return;
      if (typeof requestAnimationFrame !== "function") {
        pushLayout(callbacksRef.current.hasOverlay);
        return;
      }
      windowLayoutFrame = requestAnimationFrame(() => {
        windowLayoutFrame = 0;
        pushLayout(callbacksRef.current.hasOverlay);
      });
    };
    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(onStageResize)
        : undefined;
    resizeObserver?.observe(stageRef.current);
    window.addEventListener("resize", onWindowLayout);
    window.addEventListener("scroll", onWindowLayout, true);

    const initialOverlayOpen = callbacksRef.current.hasOverlay;
    const initialRect = computeStageRect(initialOverlayOpen);
    const initialHoles = getOpenOverlayRects();
    lastLayoutJsonRef.current = JSON.stringify({
      rect: initialRect,
      holes: initialHoles,
      overlayOpen: initialOverlayOpen,
    });

    if (
      !postNativeScreen(id, "start", {
        rect: initialRect,
        holes: initialHoles,
        overlayOpen: initialOverlayOpen,
        smooth: smoothRef.current,
        preferH264: codecChoice === "h264",
        fullscreen: callbacksRef.current.fullscreen,
        audioMuted: !audioEnabledRef.current,
      })
    ) {
      fail({
        code: "native_unavailable",
        recoverable: true,
        fallbackImmediately: true,
        message: "原生屏幕组件不可用",
      });
    } else {
      if (callbacksRef.current.controlWanted) {
        postNativeScreen(id, "control", { enabled: true });
      }
      connectTimer = setTimeout(
        () =>
          fail({
            code: "transport_timeout",
            recoverable: true,
            message: "原生视频直连超时",
          }),
        30_000,
      );
      if (streams.path !== "direct") {
        streams.connect(true);
      }
      void link
        .call("screen.start", {})
        .then(async (viewer) => {
          if (!alive) return;
          const nextDisplays = viewer.displays.slice(0, 16);
          setDisplays(nextDisplays);
          if (
            nextDisplays.length > 0 &&
            !nextDisplays.some((d) => d.index === startTarget.display)
          ) {
            startTarget.display = nextDisplays[0]!.index;
            appliedTarget = { ...appliedTarget, display: startTarget.display };
            desiredTargetRef.current = {
              ...desiredTargetRef.current,
              display: startTarget.display,
            };
            callbacksRef.current.onDisplayChange(startTarget.display);
          }
          const opened = await openWebSocket(
            streams,
            viewer.port,
            nativeScreenQuery(
              viewer.token,
              startTarget.display,
              startTarget.width,
              startTarget.maxFps,
              codecChoice === "auto",
              matchResolution ? viewerScreenMatch() : undefined,
              audioEnabledRef.current,
              callbacksRef.current.controlWanted,
              {
                nativeTransport: true,
                chroma: chromaChoice,
                fastRelay: fastRelayRef.current,
              },
            ),
            {
              open: () => {
                socketOpen = true;
                flushOutgoing();
              },
              data: (raw) => {
                if (!alive) return;
                try {
                  const message = screenSignal(raw);
                  if (typeof message.notice === "string" && message.notice) {
                    const text = message.notice.slice(0, 400);
                    setNotice(text);
                    clearTimeout(noticeTimerRef.current);
                    noticeTimerRef.current = setTimeout(() => {
                      setNotice((current) => (current === text ? undefined : current));
                    }, 6_000);
                  }
                  postNativeScreen(id, "signal", { message });
                  const nativeSignal = message.native as
                    | { t?: unknown; relayed?: unknown }
                    | undefined;
                  if (
                    nativeSignal?.t === "path" &&
                    typeof nativeSignal.relayed === "boolean"
                  ) {
                    remoteRelayed = nativeSignal.relayed;
                    applyCombinedPath();
                  }
                  const sess = message.session as
                    | {
                        t?: string;
                        configure?: boolean;
                        pause?: boolean;
                        version?: number;
                        requestId?: number;
                        paused?: boolean;
                        generation?: number;
                        display?: number;
                        width?: number;
                        maxFps?: number;
                      }
                    | undefined;
                  if (
                    !capabilities.known &&
                    sess?.t === "capabilities" &&
                    sess.version === 1
                  ) {
                    capabilities.known = true;
                    capabilities.configure = sess.configure === true;
                    capabilities.pause = sess.pause === true;
                    clearTimeout(capabilitiesTimer);
                    const desired = desiredTargetRef.current;
                    const desiredWidthNum =
                      desired.width === "native" ? WIDEST_SCREEN : Number(desired.width);
                    const desiredMaxFpsNum = Number(desired.maxFps);
                    const initialGenerationReady =
                      capabilities.configure &&
                      typeof sess.generation === "number" &&
                      Number.isSafeInteger(sess.generation) &&
                      sess.generation >= 0 &&
                      sess.display === desired.display &&
                      sess.paused === desired.paused &&
                      typeof sess.width === "number" &&
                      sess.width === desiredWidthNum &&
                      (sess.maxFps === undefined || sess.maxFps === desiredMaxFpsNum);
                    if (initialGenerationReady) {
                      appliedTarget = { ...desired };
                    } else if (
                      capabilities.configure &&
                      !(desired.paused && !capabilities.pause)
                    ) {
                      // Legacy hosts or sessions whose desired target changed while connecting
                      // require an initial `screen.configure` -> `configured` handshake.
                      sendConfigure(desired);
                    } else {
                      sessionHandle.apply(desired);
                    }
                  } else if (
                    sess?.t === "configured" &&
                    sess.requestId === awaitingPauseId &&
                    sess.paused === true
                  ) {
                    clearTimeout(pauseTimer);
                    awaitingPauseId = undefined;
                  }
                } catch (err) {
                  fail(err);
                }
              },
              close: (reason) => {
                if (!alive) return;
                if (reason === SCREEN_TAKEN) {
                  fail({ code: "taken_over", recoverable: false, message: reason });
                } else if (reason === SCREEN_IDLE) {
                  fail({ code: "idle_timeout", recoverable: false, message: reason });
                } else {
                  fail({
                    code: "transport_disconnected",
                    recoverable: true,
                    message: reason || "屏幕连接已断开",
                  });
                }
              },
            },
          );
          if (!alive) {
            opened.close();
          } else {
            socket = opened;
            flushOutgoing();
            capabilitiesTimer = setTimeout(() => {
              if (!alive || capabilities.known) return;
              capabilities.known = true;
              sessionHandle.apply(desiredTargetRef.current);
            }, CAPABILITIES_WAIT_MS);
          }
        })
        .catch(fail);
    }

    return () => {
      teardown();
      resizeObserver?.disconnect();
      if (windowLayoutFrame && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(windowLayoutFrame);
      }
      window.removeEventListener(DESKTOP_NATIVE_SCREEN_EVENT, onNativeEvent);
      window.removeEventListener("resize", onWindowLayout);
      window.removeEventListener("scroll", onWindowLayout, true);
    };
  }, [
    chromaChoice,
    codecChoice,
    matchResolution,
    computeStageRect,
    dormant,
    internalRetryNonce,
    link,
    pushLayout,
    revision,
    streams,
  ]);

  // Wake direct bulk streams when resuming the retained native stage (zero cooldown).
  useEffect(() => {
    if (active && streams.path !== "direct") {
      streams.connect(true);
    }
  }, [active, streams]);

  // Apply in-band display / width / fps / pause changes to the running session.
  useEffect(() => {
    const resolvedWidth =
      widthChoice === "auto" &&
      fittedWidth === undefined &&
      stageRef.current &&
      stageRef.current.clientWidth > 0
        ? autoScreenWidth(
            {
              width: stageRef.current.clientWidth,
              height: stageRef.current.clientHeight,
              ratio: typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
            },
            pictureAspect,
            Number(effectiveMaxFps),
          )
        : effectiveWidth;
    const next: NativeScreenTarget = {
      display,
      width: resolvedWidth,
      maxFps: effectiveMaxFps,
      paused: !active,
    };
    desiredTargetRef.current = next;
    if (liveSessionRef.current) {
      liveSessionRef.current.apply(next);
    } else if (active && dormant) {
      setDormant(false);
    }
  }, [active, display, dormant, effectiveMaxFps, effectiveWidth, fittedWidth, pictureAspect, widthChoice]);

  // Report structured status upward to unified RemoteScreenWorkspace chrome.
  useEffect(() => {
    const isLive = Boolean(nativeStatus.live && !error);
    onStatusChange({
      phase: error
        ? "error"
        : !active || dormant
          ? "paused"
          : retrying
            ? "retrying"
            : isLive
              ? "live"
              : "connecting",
      live: isLive,
      displays,
      controlling: nativeStatus.control === true,
      controlRequested: nativeStatus.controlRequested === true,
      canControl: isLive,
      audioAvailable: nativeStatus.audioAvailable,
      audioMuted: nativeStatus.audioMuted,
      taken: failureCode === "taken_over" || error === SCREEN_TAKEN,
      idle: failureCode === "idle_timeout" || error === SCREEN_IDLE,
      error: error ?? nativeStatus.controlError,
      notice,
      telemetry: {
        ...latestTelemetryRef.current,
        ...buildNativeTelemetrySnapshot(nativeStatus, codecChoice, displayFps),
        fps: latestTelemetryRef.current.fps,
        bitrateMbps: latestTelemetryRef.current.bitrateMbps,
        rttMs: latestTelemetryRef.current.rttMs,
        fecRecovered: latestTelemetryRef.current.fecRecovered,
        ltrRecoveries: latestTelemetryRef.current.ltrRecoveries,
      },
    });
  }, [
    active,
    codecChoice,
    displayFps,
    displays,
    dormant,
    error,
    failureCode,
    nativeStatus,
    notice,
    onStatusChange,
    retrying,
  ]);

  const resolvedEngine =
    nativeStatus.renderer === "DXGI" || getNativeViewerEngine() === "dxgi"
      ? "dxgi"
      : "metal";

  return (
    <div
      ref={stageRef}
      data-stage-engine={resolvedEngine}
      data-overlay-yielded={hasOverlay ? "true" : undefined}
      className="ls-screen-stage-viewport"
    />
  );
}
