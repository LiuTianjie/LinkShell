import {
  useCallback,
  useEffect,
  useLayoutEffect,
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
  isPhysicalModifierCode,
  mouseButton,
  namedKey,
  physicalKeyCode,
  pictureFraction,
  remoteModifiers,
  screenPlatform,
  shortcutKey,
  snappedRect,
  textInput,
  viewerScreenMatch,
  wheelPixels,
  type CursorShape,
  type ReceiverState,
} from "../../core/screen-client";
import { LiveOverlaySvg } from "./LiveOverlaySvg";
import type { SharedStageProps } from "./stage-types";
import "./WebRtcScreenStage.css";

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
  onRouteHintChange,
  onStatusChange,
  onRegisterAudioUnlock,
  liveController,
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
  const latestShapeRef = useRef<CursorShape | undefined>(undefined);
  const canInputRef = useRef(false);
  const lastRawPointerAtRef = useRef(-Infinity);
  const lastWheelAtRef = useRef(-Infinity);
  const captureResizeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [stageSize, setStageSize] = useState<{
    width: number;
    height: number;
    dpr: number;
  }>(() => {
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const fallbackWidth =
      typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280;
    const fallbackHeight =
      typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 720;
    return { width: fallbackWidth, height: fallbackHeight, dpr };
  });
  const [captureSize, setCaptureSize] = useState(stageSize);
  const [receiverState, setReceiverState] = useState<ReceiverState | null>(null);

  const localPlat = screenPlatform(rawPlatform);
  const remotePlat = screenPlatform(remotePlatform);

  // Synchronously measure viewport dimensions before paint so frame 0 connects at the real
  // stage width instead of thrashing from 1280px, while debouncing subsequent capture resizes.
  useLayoutEffect(() => {
    const node = viewportRef.current;
    if (!node) return undefined;
    const readSize = () => {
      const dpr =
        typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      if (node.clientWidth > 0 && node.clientHeight > 0) {
        return { width: node.clientWidth, height: node.clientHeight, dpr };
      }
      return undefined;
    };
    const initial = readSize();
    if (initial) {
      setStageSize(initial);
      setCaptureSize(initial);
    }
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      const next = readSize();
      if (!next) return;
      setStageSize((prev) =>
        prev.width === next.width && prev.height === next.height && prev.dpr === next.dpr
          ? prev
          : next,
      );
      clearTimeout(captureResizeTimerRef.current);
      captureResizeTimerRef.current = setTimeout(() => {
        setCaptureSize((prev) =>
          prev.width === next.width && prev.height === next.height && prev.dpr === next.dpr
            ? prev
            : next,
        );
      }, 350);
    });
    observer.observe(node);
    return () => {
      clearTimeout(captureResizeTimerRef.current);
      observer.disconnect();
    };
  }, []);

  const aspect =
    receiverState?.picture &&
    receiverState.picture.width > 0 &&
    receiverState.picture.height > 0
      ? receiverState.picture.width / receiverState.picture.height
      : undefined;
  // The picture's aspect is unknown again after every reconnect. On a host without in-band
  // configure a new width bucket means a reconnect, so fitting without the aspect and then
  // with it flipped between two buckets forever; the last known aspect keeps one answer.
  const lastAspectRef = useRef<number | undefined>(undefined);
  if (aspect !== undefined) lastAspectRef.current = aspect;
  const fitAspect = aspect ?? lastAspectRef.current;

  const autoFittedPx = useMemo(
    () =>
      fittedScreenWidth(
        { width: captureSize.width, height: captureSize.height },
        captureSize.dpr,
        fitAspect,
      ),
    [fitAspect, captureSize.dpr, captureSize.height, captureSize.width],
  );

  const targetWidthPx = useMemo(
    () => chosenScreenWidth(widthChoice, autoFittedPx),
    [autoFittedPx, widthChoice],
  );
  const targetMaxFps = Number(fpsChoice) || 60;

  const latestTargetRef = useRef({
    display,
    width: targetWidthPx,
    widthChoice,
    maxFps: targetMaxFps,
    active,
    controlWanted,
    audioEnabled,
    onDisplayChange,
    onRouteHintChange,
    onRegisterAudioUnlock,
  });
  latestTargetRef.current = {
    display,
    width: targetWidthPx,
    widthChoice,
    maxFps: targetMaxFps,
    active,
    controlWanted,
    audioEnabled,
    onDisplayChange,
    onRouteHintChange,
    onRegisterAudioUnlock,
  };

  // Create & manage ScreenReceiver instance.
  useEffect(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return undefined;

    const initial = latestTargetRef.current;
    // Measure viewport synchronously right before opening ScreenReceiver so initial width
    // matches the mounted container even if React batched state updates from useLayoutEffect.
    let initialWidth = initial.width;
    const viewportNode = viewportRef.current;
    if (viewportNode && viewportNode.clientWidth > 0 && viewportNode.clientHeight > 0) {
      const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      const measuredAuto = fittedScreenWidth(
        { width: viewportNode.clientWidth, height: viewportNode.clientHeight },
        dpr,
        lastAspectRef.current,
      );
      initialWidth = chosenScreenWidth(initial.widthChoice, measuredAuto);
    }
    const cursorEchoEl = cursorEchoRef.current;
    let echoClearTimer: ReturnType<typeof setTimeout> | undefined;
    latestShapeRef.current = undefined;

    if (streams.path !== "direct") {
      streams.connect(true);
    }
    const receiver = new ScreenReceiver({
      link,
      streams,
      target: {
        display: initial.display,
        width: initialWidth,
        maxFps: initial.maxFps,
      },
      active: initial.active,
      control: initial.controlWanted,
      audio: initial.audioEnabled,
      hevc: codecChoice === "auto",
      match: matchResolution ? viewerScreenMatch() : undefined,
      pacing: pacingChoice,
      relayed: streams.path === "relay",
      videoTrack: transportMode !== "compat",
      video,
      canvas,
      onState: (next) => {
        setReceiverState(next);
        if (next.display !== latestTargetRef.current.display && next.displays.length > 0) {
          latestTargetRef.current.onDisplayChange(next.display);
        }
        const livePath = next.stats?.path;
        if (livePath === "relay" || livePath === "direct" || livePath === "lan") {
          latestTargetRef.current.onRouteHintChange?.(
            livePath === "relay" ? "relay" : "direct",
          );
        }
      },
      onShape: (shape) => {
        latestShapeRef.current = shape;
        const frameEl = frameRef.current;
        if (frameEl) {
          frameEl.style.cursor = canInputRef.current && shape ? cursorCss(shape) : "";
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
  canInputRef.current = canInput;

  useEffect(() => {
    const frameEl = frameRef.current;
    if (!frameEl) return;
    frameEl.style.cursor =
      canInput && latestShapeRef.current ? cursorCss(latestShapeRef.current) : "";
  }, [canInput]);

  // Listen to native `pointerrawupdate` on Chromium/Electron to bypass VSync mouse coalescing
  // (eliminating up to 16.7 ms pointer lag on 60 Hz displays).
  useEffect(() => {
    const node = frameRef.current;
    if (!node) return undefined;
    const onRawMove = (event: Event) => {
      if (!canInputRef.current) return;
      const pe = event as globalThis.PointerEvent;
      lastRawPointerAtRef.current =
        typeof performance !== "undefined" ? performance.now() : Date.now();
      const coalesced =
        typeof pe.getCoalescedEvents === "function" ? pe.getCoalescedEvents() : undefined;
      const sample = coalesced && coalesced.length > 0 ? coalesced[coalesced.length - 1]! : pe;
      const pt = resolvePointerFraction(
        sample.clientX,
        sample.clientY,
        sample.buttons > 0,
      );
      if (pt) receiverRef.current?.pointer(pt.x, pt.y);
    };
    node.addEventListener("pointerrawupdate", onRawMove);
    return () => {
      node.removeEventListener("pointerrawupdate", onRawMove);
    };
  }, [resolvePointerFraction]);

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!canInput) return;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    // Skip redundant VSync-coalesced pointermove when native `pointerrawupdate` is actively firing.
    if (now - lastRawPointerAtRef.current < 50) return;
    const nativeEvent = event.nativeEvent as globalThis.PointerEvent;
    const coalesced =
      typeof nativeEvent.getCoalescedEvents === "function"
        ? nativeEvent.getCoalescedEvents()
        : undefined;
    const sample =
      coalesced && coalesced.length > 0 ? coalesced[coalesced.length - 1]! : nativeEvent;
    const pt = resolvePointerFraction(
      sample.clientX,
      sample.clientY,
      sample.buttons > 0,
    );
    if (pt) receiverRef.current?.pointer(pt.x, pt.y);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!canInput) return;
    const liveState = liveController?.getState();
    if (liveController && liveState && liveState.state === "active" && liveState.mode === "copilot") {
      // 0ms optimistic local barge-in when the user reaches in during Copilot automation.
      void liveController.bargeIn("human_input");
    }
    const btn = mouseButton(event.button, receiverRef.current?.supportsPhysicalKeys === true);
    if (!btn) return;
    // Refresh cached rect on click so animated sidebar/layout transitions never offset click targets.
    refreshFrameRect();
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
    const btn = mouseButton(event.button, true);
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
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    // Send mid-stream pixel-delta trackpad/wheel bursts on the lossy `pointer` lane to eliminate
    // SCTP HoL blocking while keeping the initial gesture tick and discrete wheel clicks reliable.
    const isMidStream = event.deltaMode === 0 && now - lastWheelAtRef.current < 120;
    lastWheelAtRef.current = now;
    const { dx, dy } = wheelPixels(event);
    receiverRef.current?.scroll(
      dx,
      dy,
      pt.x,
      pt.y,
      remoteModifiers(event, localPlat, remotePlat),
      isMidStream,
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
    const receiver = receiverRef.current;
    if (receiver?.supportsPhysicalKeys) {
      const phys = physicalKeyCode(event.code, localPlat, remotePlat);
      if (phys && isPhysicalModifierCode(event.code)) {
        if (event.key === "Meta" || event.key === "Alt") event.preventDefault();
        if (!event.repeat) {
          receiver.physicalKey(true, phys, false);
        }
        return;
      }
      const hasCommandMod = event.metaKey || event.ctrlKey || event.altKey;
      const isNamedOrSpace = Boolean(namedKey(event)) || event.code === "Space";
      if (phys && (hasCommandMod || isNamedOrSpace)) {
        event.preventDefault();
        // macOS Chromium never fires `keyup` for non-modifier keys pressed while `Meta` is held;
        // release immediately (matching native `DesktopScreenSurface.sendHeldKey(releaseNow: true)`).
        const releaseNow = localPlat === "mac" && event.metaKey;
        receiver.physicalKey(true, phys, event.repeat, releaseNow);
        return;
      }
    }
    const mods = remoteModifiers(event, localPlat, remotePlat);
    const hasCommandMod = mods.some((m) => m !== "shift");
    const keyName = hasCommandMod ? shortcutKey(event) : namedKey(event);
    if (keyName) {
      event.preventDefault();
      receiver?.key(keyName, mods);
    }
  };

  const handleKeyUp = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const receiver = receiverRef.current;
    if (!receiver?.supportsPhysicalKeys) return;
    if (
      localPlat === "mac" &&
      (event.code === "MetaLeft" ||
        event.code === "MetaRight" ||
        event.code === "OSLeft" ||
        event.code === "OSRight")
    ) {
      receiver.releaseNonModifierPhysicalKeys(isPhysicalModifierCode);
    }
    const phys = physicalKeyCode(event.code, localPlat, remotePlat);
    if (phys) {
      receiver.physicalKey(false, phys);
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
      onTransitionEnd={refreshFrameRect}
      onPointerMoveCapture={() => {
        // When `canInput` is true, `ScreenReceiver.post()` already updates activity; only ping
        // from capture when watching without input so 1000 Hz mouse moves stay lightweight.
        if (active && !canInput) receiverRef.current?.used();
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
        {liveController && (showVideo || showCanvas) ? (
          <LiveOverlaySvg
            width={snappedStageBox.width}
            height={snappedStageBox.height}
            mode={liveController.getState().mode}
            subscribeOverlay={liveController.subscribeOverlay}
            getInitialFrame={liveController.getOverlayFrame}
          />
        ) : null}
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
        onKeyUp={handleKeyUp}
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
