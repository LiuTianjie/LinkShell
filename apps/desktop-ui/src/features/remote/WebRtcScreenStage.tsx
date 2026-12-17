import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { rawPlatform } from "../../bridge/desktop-bridge";
import {
  ScreenReceiver,
  chosenScreenWidth,
  ClickCounter,
  cursorCss,
  fittedRect,
  fittedScreenWidth,
  mouseButton,
  namedKey,
  pictureFraction,
  remoteModifiers,
  screenPlatform,
  shortcutKey,
  snappedRect,
  textInput,
  viewerScreenMatch,
  wheelPixels,
  type ReceiverState,
} from "../../core/screen-client";
import type { SharedStageProps } from "./stage-types";

/**
 * Unified WebRTC Video + 4 DataChannels + WebCodecs/Canvas Byte-Stream Fallback Stage.
 * Powers Windows Desktop, Linux/Browser dev mode, and automatic macOS fallback when direct Metal
 * UDP/ICE is blocked by strict corporate firewalls.
 */
export function WebRtcScreenStage({
  link,
  streams,
  active,
  fullscreen,
  display,
  widthChoice,
  fpsChoice,
  codecChoice,
  matchResolution,
  pacingChoice,
  transportMode,
  controlWanted,
  audioEnabled = false,
  remotePlatform,
  revision,
  onDisplayChange,
  onStatusChange,
  onRegisterAudioUnlock,
}: SharedStageProps): JSX.Element {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const frameRectRef = useRef<{ x: number; y: number; width: number; height: number } | null>(null);
  const cursorEchoRef = useRef<HTMLSpanElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imeRef = useRef<HTMLTextAreaElement | null>(null);
  const receiverRef = useRef<ScreenReceiver | null>(null);
  const clicksRef = useRef(new ClickCounter());
  const composingRef = useRef(false);

  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [stageSize, setStageSize] = useState<{
    width: number;
    height: number;
    dpr: number;
  }>({ width: 1280, height: 720, dpr: 1 });
  const [receiverState, setReceiverState] = useState<ReceiverState | null>(null);

  const localPlat = screenPlatform(rawPlatform);
  const remotePlat = screenPlatform(remotePlatform);

  // Measure viewport dimensions + devicePixelRatio for whole-pixel snapped presentation.
  useEffect(() => {
    const node = viewportRef.current;
    if (!node) return undefined;
    const measure = () => {
      const dpr =
        typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      if (node.clientWidth > 0 && node.clientHeight > 0) {
        setStageSize({
          width: node.clientWidth,
          height: node.clientHeight,
          dpr,
        });
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const aspect =
    receiverState?.picture &&
    receiverState.picture.width > 0 &&
    receiverState.picture.height > 0
      ? receiverState.picture.width / receiverState.picture.height
      : undefined;

  const autoFittedPx = useMemo(
    () =>
      fittedScreenWidth(
        { width: stageSize.width, height: stageSize.height },
        stageSize.dpr,
        aspect,
      ),
    [aspect, stageSize.dpr, stageSize.height, stageSize.width],
  );

  const targetWidthPx = useMemo(
    () => chosenScreenWidth(widthChoice, autoFittedPx),
    [autoFittedPx, widthChoice],
  );
  const targetMaxFps = Number(fpsChoice) || 60;

  const latestTargetRef = useRef({
    display,
    width: targetWidthPx,
    maxFps: targetMaxFps,
    active,
    controlWanted,
    audioEnabled,
    onDisplayChange,
    onRegisterAudioUnlock,
  });
  latestTargetRef.current = {
    display,
    width: targetWidthPx,
    maxFps: targetMaxFps,
    active,
    controlWanted,
    audioEnabled,
    onDisplayChange,
    onRegisterAudioUnlock,
  };

  // Create & manage ScreenReceiver instance.
  useEffect(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return undefined;

    const initial = latestTargetRef.current;
    const cursorEchoEl = cursorEchoRef.current;
    let echoClearTimer: ReturnType<typeof setTimeout> | undefined;

    const receiver = new ScreenReceiver({
      link,
      streams,
      target: {
        display: initial.display,
        width: initial.width,
        maxFps: initial.maxFps,
      },
      active: initial.active,
      control: initial.controlWanted,
      audio: initial.audioEnabled,
      hevc: codecChoice === "auto",
      match: matchResolution ? viewerScreenMatch() : undefined,
      pacing: pacingChoice,
      relayed: streams.path !== "direct",
      videoTrack: transportMode !== "compat",
      video,
      canvas,
      onState: (next) => {
        setReceiverState(next);
        if (next.display !== latestTargetRef.current.display && next.displays.length > 0) {
          latestTargetRef.current.onDisplayChange(next.display);
        }
      },
      onCursor: (x, y) => {
        // Mutate the cursor echo element directly instead of triggering React re-renders on cursor updates.
        if (cursorEchoEl) {
          cursorEchoEl.style.left = `${(x * 100).toFixed(2)}%`;
          cursorEchoEl.style.top = `${(y * 100).toFixed(2)}%`;
          cursorEchoEl.style.opacity = "1";
        }
        clearTimeout(echoClearTimer);
        echoClearTimer = setTimeout(() => {
          if (cursorEchoEl) {
            cursorEchoEl.style.opacity = "0";
          }
        }, 900);
      },
    });
    receiverRef.current = receiver;
    latestTargetRef.current.onRegisterAudioUnlock?.(() => receiver.unlockAudio());

    return () => {
      latestTargetRef.current.onRegisterAudioUnlock?.(undefined);
      clearTimeout(echoClearTimer);
      if (cursorEchoEl) {
        cursorEchoEl.style.opacity = "0";
      }
      receiver.stop();
      if (receiverRef.current === receiver) receiverRef.current = null;
    };
  }, [codecChoice, link, matchResolution, pacingChoice, reconnectNonce, revision, streams, transportMode]);

  // Apply in-band display / resolution / fps updates without tearing down WebRTC when supported.
  useEffect(() => {
    const receiver = receiverRef.current;
    if (!receiver) return;
    const outcome = receiver.setTarget({
      display,
      width: targetWidthPx,
      maxFps: targetMaxFps,
    });
    if (outcome === "reconnect") {
      setReconnectNonce((n) => n + 1);
    }
  }, [display, targetMaxFps, targetWidthPx]);

  useEffect(() => {
    receiverRef.current?.setActive(active);
  }, [active]);

  useEffect(() => {
    receiverRef.current?.setControl(controlWanted);
  }, [controlWanted]);

  useEffect(() => {
    receiverRef.current?.setAudio(audioEnabled);
  }, [audioEnabled]);

  // Release any held keys/mouse buttons when the window loses focus or hides so modifiers never stick.
  useEffect(() => {
    const onBlur = () => {
      receiverRef.current?.releaseAll();
    };
    const onVisibility = () => {
      if (document.hidden) receiverRef.current?.releaseAll();
    };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // Report structured status upward to unified RemoteScreenWorkspace chrome.
  useEffect(() => {
    if (!receiverState) {
      onStatusChange({
        phase: "connecting",
        live: false,
        displays: [],
        controlling: false,
        controlRequested: controlWanted,
        canControl: false,
        telemetry: {
          engine: transportMode === "compat" ? "compat" : "webrtc",
        },
      });
      return;
    }

    const isLive =
      (receiverState.phase === "live" || receiverState.phase === "receiving") &&
      Boolean(receiverState.picture);
    const phase =
      receiverState.phase === "error"
        ? "error"
        : receiverState.phase === "paused"
          ? "paused"
          : receiverState.phase === "recovering"
            ? "retrying"
            : isLive
              ? "live"
              : "connecting";

    onStatusChange({
      phase,
      live: isLive,
      displays: receiverState.displays,
      controlling: receiverState.canInput,
      controlRequested:
        controlWanted &&
        !receiverState.canInput &&
        receiverState.control.available !== false,
      canControl:
        !receiverState.control.known || receiverState.control.available,
      taken: receiverState.taken,
      idle: receiverState.idle,
      error: receiverState.error,
      notice: receiverState.notice,
      telemetry: {
        engine: receiverState.transport === "socket" ? "compat" : "webrtc",
        path: receiverState.stats?.path,
        width: receiverState.stats?.width ?? receiverState.picture?.width,
        height: receiverState.stats?.height ?? receiverState.picture?.height,
        fps: receiverState.stats?.fps,
        codec:
          receiverState.stats?.codec ??
          (codecChoice === "auto" ? "Auto" : "H.264"),
        bitrateMbps: receiverState.stats?.bitrateMbps,
        rttMs: receiverState.stats?.rttMs,
        hardware: receiverState.stats?.hardware,
      },
    });
  }, [codecChoice, controlWanted, onStatusChange, receiverState, transportMode]);

  const snappedStageBox = useMemo(() => {
    const pic = receiverState?.picture;
    if (!pic || pic.width <= 0 || pic.height <= 0) {
      return {
        x: 0,
        y: 0,
        width: stageSize.width,
        height: stageSize.height,
      };
    }
    const raw = fittedRect(pic, {
      width: stageSize.width,
      height: stageSize.height,
    });
    return snappedRect(raw, stageSize.dpr);
  }, [receiverState?.picture, stageSize.dpr, stageSize.height, stageSize.width]);

  const refreshFrameRect = useCallback(() => {
    const node = frameRef.current;
    if (!node) {
      frameRectRef.current = null;
      return;
    }
    const box = node.getBoundingClientRect();
    frameRectRef.current = { x: box.left, y: box.top, width: box.width, height: box.height };
  }, []);

  // Cache `frameRef.getBoundingClientRect()` across resize/scroll/layout changes so high-frequency
  // `pointermove` events (120-1000 Hz) never trigger synchronous browser layout reflows.
  useEffect(() => {
    const node = frameRef.current;
    if (!node) return undefined;
    refreshFrameRect();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(refreshFrameRect) : undefined;
    observer?.observe(node);
    if (viewportRef.current) observer?.observe(viewportRef.current);
    window.addEventListener("resize", refreshFrameRect);
    window.addEventListener("scroll", refreshFrameRect, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", refreshFrameRect);
      window.removeEventListener("scroll", refreshFrameRect, true);
    };
  }, [refreshFrameRect, snappedStageBox.height, snappedStageBox.width, stageSize.height, stageSize.width, fullscreen]);

  const resolvePointerFraction = useCallback(
    (clientX: number, clientY: number, clamp = false) => {
      let box = frameRectRef.current;
      if (!box || box.width <= 0 || box.height <= 0) {
        const node = frameRef.current;
        if (!node) return undefined;
        const measured = node.getBoundingClientRect();
        box = { x: measured.left, y: measured.top, width: measured.width, height: measured.height };
        if (box.width > 0 && box.height > 0) frameRectRef.current = box;
      }
      return pictureFraction(box, clientX, clientY, clamp, fullscreen);
    },
    [fullscreen],
  );

  const canInput = Boolean(receiverState?.canInput);

  const customCursorStyle = useMemo(() => {
    if (!canInput) return undefined;
    const shape = receiverState?.shape;
    return shape ? cursorCss(shape) : undefined;
  }, [canInput, receiverState?.shape]);

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!canInput) return;
    const pt = resolvePointerFraction(
      event.clientX,
      event.clientY,
      event.buttons > 0,
    );
    if (pt) receiverRef.current?.pointer(pt.x, pt.y);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!canInput) return;
    const btn = mouseButton(event.button);
    if (!btn) return;
    const pt = resolvePointerFraction(event.clientX, event.clientY, false);
    if (!pt) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic pointer events in tests.
    }
    imeRef.current?.focus({ preventScroll: true });
    receiverRef.current?.button(
      true,
      btn,
      pt.x,
      pt.y,
      Math.max(event.detail, clicksRef.current.down(btn, event.clientX, event.clientY, event.timeStamp)),
      remoteModifiers(event, localPlat, remotePlat),
    );
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const btn = mouseButton(event.button);
    if (!btn) return;
    const pt =
      resolvePointerFraction(event.clientX, event.clientY, true) ?? {
        x: 0.5,
        y: 0.5,
      };
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore.
    }
    receiverRef.current?.button(
      false,
      btn,
      pt.x,
      pt.y,
      clicksRef.current.current(btn),
      remoteModifiers(event, localPlat, remotePlat),
    );
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!canInput) return;
    const pt = resolvePointerFraction(event.clientX, event.clientY, false);
    if (!pt) return;
    event.preventDefault();
    const { dx, dy } = wheelPixels(event);
    receiverRef.current?.scroll(
      dx,
      dy,
      pt.x,
      pt.y,
      remoteModifiers(event, localPlat, remotePlat),
    );
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (!canInput || composingRef.current || event.nativeEvent.isComposing) {
      return;
    }
    // The window's own full-screen keys stay here: forwarded, nothing would leave full screen
    // (Windows has no menu to fall back on).
    if (isLocalFullscreenKey(event)) return;
    // AltGr types a character (Chromium on Windows reports it as Ctrl+Alt): let it arrive as
    // text, not as a ⌘⌥ shortcut on the remote.
    if (isAltGraphCharacter(event, localPlat)) return;
    const mods = remoteModifiers(event, localPlat, remotePlat);
    const hasCommandMod = mods.some((m) => m !== "shift");
    const keyName = hasCommandMod ? shortcutKey(event) : namedKey(event);
    if (keyName) {
      event.preventDefault();
      receiverRef.current?.key(keyName, mods);
    }
  };

  const showVideo =
    receiverState?.transport === "video" && Boolean(receiverState.picture);
  const showCanvas =
    receiverState?.transport === "socket" && Boolean(receiverState.picture);

  return (
    <div
      ref={viewportRef}
      data-stage-engine="webrtc"
      className="ls-screen-stage-viewport"
      onPointerMoveCapture={() => {
        if (active) receiverRef.current?.used();
      }}
      onPointerDownCapture={() => {
        if (active) {
          receiverRef.current?.used();
          receiverRef.current?.unlockAudio();
        }
      }}
      onWheelCapture={() => {
        if (active) receiverRef.current?.used();
      }}
      onKeyDownCapture={() => {
        if (active) {
          receiverRef.current?.used();
          receiverRef.current?.unlockAudio();
        }
      }}
    >
      <div
        ref={frameRef}
        data-controlling={canInput ? "true" : undefined}
        style={{
          width: `${snappedStageBox.width}px`,
          height: `${snappedStageBox.height}px`,
          cursor: customCursorStyle,
        }}
        className="ls-screen-fitted-frame"
        onPointerEnter={refreshFrameRect}
        onPointerMove={handlePointerMove}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onWheel={handleWheel}
        onContextMenu={(event) => {
          if (canInput) event.preventDefault();
        }}
      >
        <video
          ref={videoRef}
          muted
          playsInline
          disablePictureInPicture
          data-hidden={!showVideo ? "true" : undefined}
          className="ls-screen-media"
        />
        <canvas
          ref={canvasRef}
          data-hidden={!showCanvas ? "true" : undefined}
          className="ls-screen-media"
        />
        <span
          ref={cursorEchoRef}
          aria-hidden="true"
          style={{
            opacity: 0,
            display: showVideo || showCanvas ? undefined : "none",
          }}
          className="ls-screen-cursor-echo"
        />
      </div>

      <textarea
        ref={imeRef}
        tabIndex={canInput ? 0 : -1}
        aria-hidden="true"
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        className="ls-screen-ime-input"
        onKeyDown={handleKeyDown}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={(event) => {
          composingRef.current = false;
          const committed = event.data || event.currentTarget.value;
          if (committed && canInput) {
            receiverRef.current?.input(textInput(committed));
          }
          event.currentTarget.value = "";
        }}
        onChange={(event) => {
          if (composingRef.current) return;
          const value = event.currentTarget.value;
          if (value && canInput) {
            receiverRef.current?.input(textInput(value));
          }
          event.currentTarget.value = "";
        }}
      />
    </div>
  );
}

/** F11, or ⌃⌘F: the shortcuts that toggle this window's full screen. */
export function isLocalFullscreenKey(event: { key: string; ctrlKey: boolean; metaKey: boolean }): boolean {
  return event.key === "F11" || (event.ctrlKey && event.metaKey && event.key.toLowerCase() === "f");
}

/**
 * A character typed with AltGr (`@` on a German Q, `€`, `{`): Chromium marks it AltGraph, or on
 * Windows only as Ctrl+Alt with a character that isn't the key's own letter or digit.
 */
export function isAltGraphCharacter(
  event: { key: string; code: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean; getModifierState?: (key: "AltGraph") => boolean },
  local: string,
): boolean {
  if (event.key.length !== 1) return false;
  if (event.getModifierState?.("AltGraph")) return true;
  if (local !== "windows" || !event.ctrlKey || !event.altKey || event.metaKey) return false;
  const own = event.code.startsWith("Key")
    ? event.code.slice(3).toLowerCase()
    : event.code.startsWith("Digit")
      ? event.code.slice(5)
      : undefined;
  return event.key.toLowerCase() !== own;
}
