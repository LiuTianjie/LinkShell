import type { IDisposable, IMarker, Terminal as Xterm } from "@xterm/xterm";

/** Maximum queued live bytes before a write batch flushes immediately within the same frame. */
export const MAX_WRITE_BATCH_BYTES = 128 * 1024;
/** Idle window after which fractional alternate/TUI wheel accumulation resets cleanly. */
export const WHEEL_ACCUM_IDLE_RESET_MS = 240;
/** Maximum synthetic wheel or arrow steps emitted from a single discrete/flick wheel event. */
export const MAX_STEPS_PER_WHEEL_EVENT = 16;
/** Exponential smoothing time constant (ms) for discrete physical mouse wheel notches. */
const DISCRETE_WHEEL_EASE_TAU_MS = 38;
/** Default xterm scrollbar reservation used by `@xterm/addon-fit`. */
const XTERM_FIT_SCROLLBAR_WIDTH_PX = 14;

export type WheelGestureKind = "trackpad" | "discrete";

export interface WheelSample {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  wheelDeltaY?: number;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  timeStamp?: number;
}

/**
 * Classifies a DOM `WheelEvent` into a continuous pixel-level gesture (macOS Trackpad,
 * Magic Mouse, Windows Precision Touchpad, including OS momentum tails) versus a discrete
 * physical notched mouse wheel.
 */
export function classifyWheelGesture(
  event: WheelSample,
  prevTrackpadAt = -Infinity,
  now = typeof event.timeStamp === "number" && event.timeStamp > 0 ? event.timeStamp : Date.now(),
): { kind: WheelGestureKind; trackpadAt: number } {
  // Line (1) and Page (2) modes are always discrete wheel ticks.
  if (event.deltaMode !== 0) {
    return { kind: "discrete", trackpadAt: prevTrackpadAt };
  }
  const absY = Math.abs(event.deltaY);
  const absX = Math.abs(event.deltaX);

  // Any two-axis motion or non-integer CSS pixel delta comes from a precision touchpad.
  const hasFractional =
    Math.abs(Math.round(event.deltaY) - event.deltaY) > 0.001 ||
    Math.abs(Math.round(event.deltaX) - event.deltaX) > 0.001;
  if (hasFractional || (absX > 0 && absY > 0)) {
    return { kind: "trackpad", trackpadAt: now };
  }

  // If we are inside an active continuous trackpad stream (<140ms since last trackpad event),
  // keep momentum/fast-flick integer frames on the 1:1 trackpad path so fast flicks never flip modes.
  if (now - prevTrackpadAt < 140 && absY < 240) {
    return { kind: "trackpad", trackpadAt: now };
  }

  // Physical notched USB wheels on Chromium/Windows/Linux report exact 100px or 120px multiples
  // with legacy `wheelDeltaY` divisible by 120 and zero X component.
  const legacyWheel = event.wheelDeltaY;
  const looksLikeNotchedWheel =
    absX === 0 &&
    absY >= 40 &&
    Number.isInteger(absY) &&
    (legacyWheel !== undefined
      ? legacyWheel !== 0 && Math.abs(legacyWheel) % 120 === 0 && absY >= 48
      : absY % 100 === 0 || absY % 120 === 0);

  if (looksLikeNotchedWheel) {
    return { kind: "discrete", trackpadAt: prevTrackpadAt };
  }

  // All remaining `DOM_DELTA_PIXEL` events (including fast integer initial swipes like 60px or 85px
  // that are not 100/120 notched wheel multiples) are pixel-accurate trackpad/touchpad motion.
  return { kind: "trackpad", trackpadAt: now };
}

/**
 * Converts continuous trackpad pixels and discrete wheel ticks into whole-row steps
 * for Alternate Screen (`less`, `vim`, `man`, `git diff`) and Mouse-Tracking TUIs
 * (`tmux`, `Claude Code`, `Codex`, `lazygit`), fixing xterm 6.0.0's sluggish 0.3x
 * sensitivity and 1-step-per-event drop bug.
 */
export class StepWheelAccumulator {
  private remainderPx = 0;
  private lastEventAt = -Infinity;
  private lastTrackpadAt = -Infinity;

  reset(): void {
    this.remainderPx = 0;
  }

  consume(
    event: WheelSample,
    cellHeightPx: number,
    viewportRows: number,
    now = typeof event.timeStamp === "number" && event.timeStamp > 0 ? event.timeStamp : Date.now(),
  ): number {
    if (event.deltaY === 0 || cellHeightPx <= 0) return 0;
    const safeCell = Math.max(8, cellHeightPx);
    const fastMult = event.altKey ? 3 : 1;

    if (now - this.lastEventAt > WHEEL_ACCUM_IDLE_RESET_MS) {
      this.remainderPx = 0;
    }
    this.lastEventAt = now;

    // Instant response when reversing scroll direction: never force the user to "unwind" old remainder.
    if (this.remainderPx !== 0 && Math.sign(event.deltaY) !== Math.sign(this.remainderPx)) {
      this.remainderPx = 0;
    }

    const classified = classifyWheelGesture(event, this.lastTrackpadAt, now);
    this.lastTrackpadAt = classified.trackpadAt;

    let deltaPx: number;
    if (event.deltaMode === 1 /* DOM_DELTA_LINE */) {
      deltaPx = event.deltaY * safeCell * fastMult;
    } else if (event.deltaMode === 2 /* DOM_DELTA_PAGE */) {
      deltaPx = event.deltaY * Math.max(1, viewportRows - 1) * safeCell * fastMult;
    } else if (classified.kind === "trackpad") {
      // 1:1 finger pixel travel to terminal cell height (matching Ghostty precision:1).
      deltaPx = event.deltaY * fastMult;
    } else {
      // Physical notched mouse wheel (~100-120px): map one notch cleanly to ~3 lines.
      const notches = event.deltaY / 100;
      deltaPx = notches * 3 * safeCell * fastMult;
    }

    this.remainderPx += deltaPx;
    const rawSteps = Math.trunc(this.remainderPx / safeCell);
    if (rawSteps === 0) return 0;

    this.remainderPx -= rawSteps * safeCell;
    return Math.max(
      -MAX_STEPS_PER_WHEEL_EVENT,
      Math.min(MAX_STEPS_PER_WHEEL_EVENT, rawSteps),
    );
  }
}

export interface RafWriteBatcher {
  enqueue(data: string): void;
  flushNow(): void;
  cancel(): void;
  dispose(): void;
}

/**
 * Leading-edge + `requestAnimationFrame` trailing write coalescer:
 * - Single interactive keystroke echoes while idle write on the leading edge in 0ms
 *   (zero extra frame of typing echo lag).
 * - High-frequency output bursts arriving within the same display frame coalesce into
 *   a single `write(joined)` call per refresh tick (or flush immediately at 128 KB).
 */
export function createRafWriteBatcher(
  writeFn: (data: string) => void,
  options?: {
    maxBatchBytes?: number;
    requestFrame?: (cb: FrameRequestCallback) => number;
    cancelFrame?: (id: number) => void;
  },
): RafWriteBatcher {
  const maxBatchBytes = options?.maxBatchBytes ?? MAX_WRITE_BATCH_BYTES;
  const reqFrame =
    options?.requestFrame ??
    (typeof requestAnimationFrame === "function" ? requestAnimationFrame : undefined);
  const cancelFrame =
    options?.cancelFrame ??
    (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : undefined);

  let chunks: string[] = [];
  let queuedBytes = 0;
  let frameGateOpen = true;
  let rafId = 0;
  let disposed = false;

  const drainQueued = () => {
    if (chunks.length === 0) return;
    const payload = chunks.length === 1 ? chunks[0]! : chunks.join("");
    chunks = [];
    queuedBytes = 0;
    if (payload && !disposed) {
      writeFn(payload);
    }
  };

  const scheduleGateTick = () => {
    if (rafId || !reqFrame || disposed) return;
    rafId = reqFrame(() => {
      rafId = 0;
      if (disposed) return;
      if (chunks.length > 0) {
        drainQueued();
        // Keep gate armed for one more frame while stream is hot so back-to-back bursts stay coalesced.
        scheduleGateTick();
      } else {
        frameGateOpen = true;
      }
    });
  };

  return {
    enqueue(data: string) {
      if (!data || disposed) return;
      if (!reqFrame) {
        writeFn(data);
        return;
      }
      if (frameGateOpen && chunks.length === 0) {
        frameGateOpen = false;
        writeFn(data);
        scheduleGateTick();
        return;
      }
      chunks.push(data);
      queuedBytes += data.length;
      if (queuedBytes >= maxBatchBytes) {
        drainQueued();
      }
      scheduleGateTick();
    },
    flushNow() {
      if (disposed) return;
      drainQueued();
    },
    cancel() {
      chunks = [];
      queuedBytes = 0;
      frameGateOpen = true;
      if (rafId && cancelFrame) {
        cancelFrame(rafId);
      }
      rafId = 0;
    },
    dispose() {
      disposed = true;
      chunks = [];
      queuedBytes = 0;
      if (rafId && cancelFrame) {
        cancelFrame(rafId);
      }
      rafId = 0;
    },
  };
}

let cachedMeasureCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined;
const cellMetricsCache = new Map<string, { width: number; height: number }>();

function getMeasureContext(): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
  if (cachedMeasureCtx !== undefined) return cachedMeasureCtx;
  if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) {
    cachedMeasureCtx = null;
    return null;
  }
  try {
    if (typeof OffscreenCanvas !== "undefined") {
      const oc = new OffscreenCanvas(64, 64);
      const ctx = oc.getContext("2d");
      if (ctx) {
        cachedMeasureCtx = ctx;
        return ctx;
      }
    }
    if (typeof document !== "undefined") {
      const c = document.createElement("canvas");
      cachedMeasureCtx = c.getContext("2d");
      return cachedMeasureCtx;
    }
  } catch {
    // Headless DOM without Canvas 2D.
  }
  cachedMeasureCtx = null;
  return null;
}

/**
 * Estimates the exact `(cols, rows)` `FitAddon` will compute for a mount box of
 * `(widthPx, heightPx)` before `Xterm` opens, avoiding the `80x24 -> SIGWINCH`
 * double-prompt redraw on new terminal creation.
 */
export function estimateTerminalGrid(params: {
  widthPx: number;
  heightPx: number;
  fontSize: number;
  fontFamily: string;
  lineHeight?: number;
  dpr?: number;
}): { cols: number; rows: number } | null {
  const { widthPx, heightPx, fontSize, fontFamily } = params;
  if (!Number.isFinite(widthPx) || !Number.isFinite(heightPx) || widthPx < 40 || heightPx < 24) {
    return null;
  }
  const lineHeight = params.lineHeight ?? 1.25;
  const dpr =
    params.dpr ??
    (typeof window !== "undefined" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1);
  const key = `${fontSize}|${lineHeight}|${dpr}|${fontFamily}`;
  let cell = cellMetricsCache.get(key);
  if (!cell) {
    const ctx = getMeasureContext();
    let charWidth = fontSize * 0.6;
    let charHeight = fontSize * 1.2;
    if (ctx) {
      try {
        ctx.font = `${fontSize}px ${fontFamily}`;
        const m = ctx.measureText("W");
        if (m.width > 0) charWidth = m.width;
        if (
          "fontBoundingBoxAscent" in m &&
          "fontBoundingBoxDescent" in m &&
          typeof m.fontBoundingBoxAscent === "number" &&
          typeof m.fontBoundingBoxDescent === "number" &&
          m.fontBoundingBoxAscent + m.fontBoundingBoxDescent > 0
        ) {
          charHeight = m.fontBoundingBoxAscent + m.fontBoundingBoxDescent;
        }
      } catch {
        // Fallback to standard monospace aspect ratio.
      }
    }
    const devCharW = Math.max(1, Math.round(charWidth * dpr));
    const devCharH = Math.max(1, Math.ceil(charHeight * dpr));
    const cssCellW = devCharW / dpr;
    const cssCellH = Math.max(1, Math.floor(devCharH * lineHeight)) / dpr;
    cell = { width: cssCellW, height: cssCellH };
    if (cellMetricsCache.size > 64) cellMetricsCache.clear();
    cellMetricsCache.set(key, cell);
  }

  const usableWidth = Math.max(0, widthPx - XTERM_FIT_SCROLLBAR_WIDTH_PX);
  const cols = Math.max(10, Math.floor(usableWidth / cell.width));
  const rows = Math.max(4, Math.floor(heightPx / cell.height));
  return { cols, rows };
}

interface InternalXtermCore {
  screenElement?: HTMLElement;
  _renderService?: {
    dimensions?: {
      css?: {
        cell?: { width: number; height: number };
      };
    };
  };
  _bufferService?: {
    isUserScrolling?: boolean;
  };
  _viewport?: {
    _latestYDisp?: number;
    _suppressOnScrollHandler?: boolean;
    _scrollableElement?: {
      getScrollPosition?: () => { scrollTop: number };
      setScrollPosition?: (pos: { scrollTop: number; reuseAnimation?: boolean }) => void;
    };
  };
  _mouseService?: {
    getMouseReportCoords?: (
      event: MouseEvent | WheelEvent,
      screenElement: HTMLElement,
    ) => { col: number; row: number; x: number; y: number } | null;
  };
  coreMouseService?: {
    triggerMouseEvent?: (event: {
      col: number;
      row: number;
      x: number;
      y: number;
      button: number;
      action: number;
      ctrl?: boolean;
      alt?: boolean;
      shift?: boolean;
    }) => boolean;
  };
}

export interface XtermScrollController {
  readonly isScrollLocked: () => boolean;
  readonly getLinesFromBottom: () => number;
  restoreLinesFromBottom: (linesFromBottom: number) => void;
  scrollToBottom: () => void;
  notifyUserInput: () => void;
  syncAfterLayout: () => void;
  dispose: () => void;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/**
 * Attaches native-grade precision scrolling & scroll-lock physics to an opened `Xterm` surface:
 * - 120Hz sub-row GPU `translate3d` pixel scrolling on trackpads (zero 16px row-staircase jumps)
 * - Damped exponential ease-out (`tau = 38ms`) on discrete physical mouse wheels
 * - Immediate 1px breakaway Scroll-Lock with `IMarker` line pinning during high-speed output floods
 * - 1:1 cell-accurate wheel/arrow forwarding in Alternate Screen & Mouse-Tracking TUIs
 */
export function attachXtermScrollController(
  term: Xterm,
  mountEl: HTMLElement,
  hooks: {
    onSendInput: (data: string) => void;
    onScrollLockChange?: (locked: boolean) => void;
    onFontZoomStep?: (delta: 1 | -1) => void;
  },
): XtermScrollController {
  const core = (term as unknown as { _core?: InternalXtermCore })._core;
  const stepAccum = new StepWheelAccumulator();

  let virtualScrollTopPx = 0;
  let discreteTargetPx = 0;
  let discreteAnimActive = false;
  let discreteRafId = 0;
  let discreteLastTs = 0;
  let lastTrackpadAt = -Infinity;
  let zoomAccum = 0;

  let scrollLocked = false;
  let anchoredSubRowPx = 0;
  let anchorMarker: IMarker | undefined;
  let syncingInternal = false;
  let disposed = false;

  const getScreenEl = (): HTMLElement | null =>
    core?.screenElement ?? mountEl.querySelector<HTMLElement>(".xterm-screen");

  const getCellHeightPx = (): number => {
    const fromRender = core?._renderService?.dimensions?.css?.cell?.height;
    if (typeof fromRender === "number" && fromRender > 0) return fromRender;
    const screenEl = getScreenEl();
    if (screenEl && screenEl.clientHeight > 0 && term.rows > 0) {
      return screenEl.clientHeight / term.rows;
    }
    const fontSize = Number(term.options.fontSize) || 13;
    const lineHeight = Number(term.options.lineHeight) || 1.25;
    return Math.max(10, fontSize * lineHeight);
  };

  const setScreenSubRowTransform = (subRowPx: number) => {
    const screenEl = getScreenEl();
    if (!screenEl) return;
    if (Math.abs(subRowPx) < 0.25) {
      if (screenEl.style.transform) screenEl.style.transform = "";
    } else {
      screenEl.style.transform = `translate3d(0, ${subRowPx.toFixed(2)}px, 0)`;
    }
  };

  const disposeAnchor = () => {
    if (anchorMarker && !anchorMarker.isDisposed) {
      anchorMarker.dispose();
    }
    anchorMarker = undefined;
  };

  const updateAnchorForRow = (targetRow: number) => {
    disposeAnchor();
    const buf = term.buffer.active;
    if (buf.type !== "normal") return;
    const cursorAbsRow = buf.baseY + buf.cursorY;
    try {
      anchorMarker = term.registerMarker(targetRow - cursorAbsRow);
    } catch {
      anchorMarker = undefined;
    }
  };

  const setLockedState = (nextLocked: boolean) => {
    if (core?._bufferService) {
      core._bufferService.isUserScrolling = nextLocked;
    }
    if (scrollLocked === nextLocked) return;
    scrollLocked = nextLocked;
    hooks.onScrollLockChange?.(nextLocked);
  };

  const stopDiscreteEase = () => {
    discreteAnimActive = false;
    if (discreteRafId && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(discreteRafId);
    }
    discreteRafId = 0;
  };

  const syncViewportScrollbar = (scrollTopPx: number, targetRow: number) => {
    const vp = core?._viewport;
    if (!vp?._scrollableElement?.setScrollPosition) return;
    const prevSuppress = vp._suppressOnScrollHandler;
    try {
      vp._suppressOnScrollHandler = true;
      vp._latestYDisp = targetRow;
      vp._scrollableElement.setScrollPosition({ scrollTop: scrollTopPx });
    } catch {
      // Ignore if xterm internal viewport structure differs.
    } finally {
      vp._suppressOnScrollHandler = Boolean(prevSuppress);
    }
  };

  const applyVirtualScrollTop = (nextTopPx: number, updateAnchor = true) => {
    const buf = term.buffer.active;
    if (buf.type !== "normal" || buf.baseY <= 0) {
      virtualScrollTopPx = 0;
      anchoredSubRowPx = 0;
      disposeAnchor();
      setScreenSubRowTransform(0);
      setLockedState(false);
      return;
    }

    const cellH = getCellHeightPx();
    const maxTop = buf.baseY * cellH;
    const clampedTop = Math.max(0, Math.min(maxTop, nextTopPx));
    virtualScrollTopPx = clampedTop;

    if (clampedTop >= maxTop - 0.5) {
      virtualScrollTopPx = maxTop;
      anchoredSubRowPx = 0;
      disposeAnchor();
      setScreenSubRowTransform(0);
      syncingInternal = true;
      try {
        setLockedState(false);
        if (buf.viewportY !== buf.baseY) {
          term.scrollToBottom();
        }
        syncViewportScrollbar(maxTop, buf.baseY);
      } finally {
        syncingInternal = false;
      }
      return;
    }

    const targetRow = Math.max(0, Math.min(buf.baseY, Math.round(clampedTop / cellH)));
    const subRowPx = targetRow * cellH - clampedTop;
    anchoredSubRowPx = subRowPx;

    syncingInternal = true;
    try {
      setLockedState(true);
      if (buf.viewportY !== targetRow) {
        term.scrollToLine(targetRow);
      }
      // Keep BufferService locked even when sub-row upward offset (<0.5 cell) leaves targetRow === baseY!
      if (core?._bufferService) {
        core._bufferService.isUserScrolling = true;
      }
      syncViewportScrollbar(clampedTop, targetRow);
    } finally {
      syncingInternal = false;
    }

    if (updateAnchor) {
      updateAnchorForRow(targetRow);
    }
    setScreenSubRowTransform(subRowPx);
  };

  const stepDiscreteEase = (ts: number) => {
    discreteRafId = 0;
    if (disposed || !discreteAnimActive) return;
    const buf = term.buffer.active;
    const cellH = getCellHeightPx();
    const maxTop = Math.max(0, buf.baseY * cellH);
    discreteTargetPx = Math.max(0, Math.min(maxTop, discreteTargetPx));

    const dt = discreteLastTs > 0 ? Math.min(64, Math.max(1, ts - discreteLastTs)) : 16;
    discreteLastTs = ts;
    const remaining = discreteTargetPx - virtualScrollTopPx;
    if (Math.abs(remaining) <= 0.5) {
      discreteAnimActive = false;
      applyVirtualScrollTop(discreteTargetPx, true);
      return;
    }
    const alpha = 1 - Math.exp(-dt / DISCRETE_WHEEL_EASE_TAU_MS);
    applyVirtualScrollTop(virtualScrollTopPx + remaining * alpha, true);
    if (typeof requestAnimationFrame === "function") {
      discreteRafId = requestAnimationFrame(stepDiscreteEase);
    }
  };

  const isMouseWheelCapturedByProgram = (): boolean => {
    const mode = term.modes.mouseTrackingMode;
    return mode === "vt200" || mode === "drag" || mode === "any";
  };

  const forwardMouseTrackingWheel = (ev: WheelEvent, steps: number): boolean => {
    const screenEl = getScreenEl();
    const getCoords = core?._mouseService?.getMouseReportCoords;
    const triggerMouse = core?.coreMouseService?.triggerMouseEvent;
    if (!screenEl || typeof getCoords !== "function" || typeof triggerMouse !== "function") {
      return false;
    }
    const pos = getCoords.call(core!._mouseService, ev, screenEl);
    if (!pos) return false;
    const action = steps < 0 ? 0 /* CoreMouseAction.UP */ : 1 /* CoreMouseAction.DOWN */;
    const count = Math.min(MAX_STEPS_PER_WHEEL_EVENT, Math.abs(steps));
    let sent = false;
    for (let i = 0; i < count; i += 1) {
      // Pass a fresh payload per step because CoreMouseService mutates 0-based col/row to 1-based in place.
      const ok = triggerMouse.call(core!.coreMouseService, {
        col: pos.col,
        row: pos.row,
        x: pos.x,
        y: pos.y,
        button: 4 /* CoreMouseButton.WHEEL */,
        action,
        ctrl: ev.ctrlKey,
        alt: ev.altKey,
        shift: ev.shiftKey,
      });
      if (ok) sent = true;
    }
    return sent;
  };

  const handleWheelCapture = (ev: WheelEvent) => {
    if (disposed) return;

    // Trackpad pinch-to-zoom (Chromium delivers pinch as ctrlKey + DOM_DELTA_PIXEL wheel):
    // step font size smoothly instead of scrolling 5x wildly.
    if (ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      ev.preventDefault();
      ev.stopPropagation();
      if (hooks.onFontZoomStep && ev.deltaY !== 0) {
        zoomAccum += ev.deltaY;
        if (Math.abs(zoomAccum) >= 36) {
          const step: 1 | -1 = zoomAccum < 0 ? 1 : -1;
          zoomAccum = 0;
          hooks.onFontZoomStep(step);
        }
      }
      return;
    }

    // Pure horizontal wheel with zero vertical delta: consume inside terminal so parent panes don't shift.
    if (ev.deltaY === 0) {
      if (ev.deltaX !== 0) {
        ev.preventDefault();
      }
      return;
    }

    const cellH = getCellHeightPx();
    const forceLocalSelection =
      Boolean(term.options.macOptionClickForcesSelection) && ev.altKey;

    // 1. Mouse-tracking TUI (tmux, Claude Code, Codex, vim, lazygit, htop)
    if (isMouseWheelCapturedByProgram() && !forceLocalSelection) {
      const steps = stepAccum.consume(
        ev as unknown as WheelSample,
        cellH,
        term.rows || 24,
      );
      ev.preventDefault();
      ev.stopPropagation();
      if (steps !== 0) {
        forwardMouseTrackingWheel(ev, steps);
      }
      return;
    }

    const buf = term.buffer.active;

    // 2. Alternate screen without mouse tracking (less, man, git log, git diff, plain vim)
    if (buf.type === "alternate" || buf.baseY === 0) {
      if (buf.type === "alternate") {
        const steps = stepAccum.consume(
          ev as unknown as WheelSample,
          cellH,
          term.rows || 24,
        );
        ev.preventDefault();
        ev.stopPropagation();
        if (steps !== 0) {
          const prefix = term.modes.applicationCursorKeysMode ? "\x1bO" : "\x1b[";
          const arrow = `${prefix}${steps < 0 ? "A" : "B"}`;
          hooks.onSendInput(arrow.repeat(Math.abs(steps)));
        }
        return;
      }
      // Normal screen with 0 scrollback lines yet: prevent page bounce without emitting stray arrows into shell prompt!
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }

    // 3. Primary screen local scrollback (pixel-smooth trackpad + damped eased mouse wheel)
    ev.preventDefault();
    ev.stopPropagation();

    const maxTop = buf.baseY * cellH;
    if (!scrollLocked) {
      virtualScrollTopPx = maxTop;
    }

    const now = ev.timeStamp > 0 ? ev.timeStamp : performance.now();
    const classified = classifyWheelGesture(
      ev as unknown as WheelSample,
      lastTrackpadAt,
      now,
    );
    lastTrackpadAt = classified.trackpadAt;
    const fastMult = ev.altKey ? 3 : 1;

    if (classified.kind === "trackpad") {
      stopDiscreteEase();
      applyVirtualScrollTop(virtualScrollTopPx + ev.deltaY * fastMult, true);
      return;
    }

    // Discrete physical mouse wheel
    let deltaPx: number;
    if (ev.deltaMode === 1 /* DOM_DELTA_LINE */) {
      deltaPx = ev.deltaY * cellH * fastMult;
    } else if (ev.deltaMode === 2 /* DOM_DELTA_PAGE */) {
      deltaPx = ev.deltaY * Math.max(1, (term.rows || 24) - 1) * cellH * fastMult;
    } else {
      deltaPx = ev.deltaY * 0.75 * fastMult;
    }

    const baseTarget = discreteAnimActive ? discreteTargetPx : virtualScrollTopPx;
    discreteTargetPx = Math.max(0, Math.min(maxTop, baseTarget + deltaPx));

    if (prefersReducedMotion() || typeof requestAnimationFrame !== "function") {
      stopDiscreteEase();
      applyVirtualScrollTop(discreteTargetPx, true);
      return;
    }

    if (!discreteAnimActive) {
      discreteAnimActive = true;
      discreteLastTs = 0;
      discreteRafId = requestAnimationFrame(stepDiscreteEase);
    }
  };

  mountEl.addEventListener("wheel", handleWheelCapture, {
    capture: true,
    passive: false,
  });

  // Ensure xterm's internal wheel handler never double-fires on events handled in capture phase.
  term.attachCustomWheelEventHandler((ev) => !ev.defaultPrevented);

  const subs: IDisposable[] = [];

  // Keep scroll-lock state in sync when the user drags the scrollbar thumb or calls clear()/scrollToLine().
  subs.push(
    term.onScroll(() => {
      if (syncingInternal || disposed) return;
      const buf = term.buffer.active;
      if (buf.type !== "normal" || buf.baseY <= 0) {
        stopDiscreteEase();
        virtualScrollTopPx = 0;
        anchoredSubRowPx = 0;
        disposeAnchor();
        setScreenSubRowTransform(0);
        setLockedState(false);
        return;
      }
      const cellH = getCellHeightPx();
      const maxTop = buf.baseY * cellH;
      const rawScrollTop =
        core?._viewport?._scrollableElement?.getScrollPosition?.().scrollTop ??
        buf.viewportY * cellH;
      const atBottom = buf.viewportY >= buf.baseY && rawScrollTop >= maxTop - 0.5;
      if (atBottom) {
        stopDiscreteEase();
        virtualScrollTopPx = maxTop;
        anchoredSubRowPx = 0;
        disposeAnchor();
        setScreenSubRowTransform(0);
        setLockedState(false);
      } else {
        virtualScrollTopPx = Math.max(0, Math.min(maxTop, rawScrollTop));
        anchoredSubRowPx = 0;
        setScreenSubRowTransform(0);
        setLockedState(true);
        updateAnchorForRow(buf.viewportY);
      }
    }),
  );

  // Enforce scroll-lock pinning across arbitrarily fast output bursts & ring-buffer recycling.
  subs.push(
    term.onWriteParsed(() => {
      if (disposed) return;
      const buf = term.buffer.active;
      if (buf.type !== "normal") {
        if (scrollLocked) {
          stopDiscreteEase();
          anchoredSubRowPx = 0;
          disposeAnchor();
          setScreenSubRowTransform(0);
          setLockedState(false);
        }
        return;
      }
      const cellH = getCellHeightPx();
      if (!scrollLocked) {
        virtualScrollTopPx = buf.baseY * cellH;
        setScreenSubRowTransform(0);
        return;
      }
      // User is scroll-locked in history: pin to the tracked IMarker line (even across 10k-line recycle!)
      const pinnedRow =
        anchorMarker && !anchorMarker.isDisposed && anchorMarker.line >= 0
          ? Math.min(anchorMarker.line, buf.baseY)
          : 0;
      const pinnedTop = Math.max(
        0,
        Math.min(buf.baseY * cellH, pinnedRow * cellH - anchoredSubRowPx),
      );
      if (discreteAnimActive) {
        const shift = pinnedTop - virtualScrollTopPx;
        discreteTargetPx = Math.max(
          0,
          Math.min(buf.baseY * cellH, discreteTargetPx + shift),
        );
      }
      applyVirtualScrollTop(pinnedTop, false);
    }),
  );

  subs.push(
    term.buffer.onBufferChange((activeBuf) => {
      stopDiscreteEase();
      stepAccum.reset();
      if (activeBuf.type === "alternate") {
        anchoredSubRowPx = 0;
        disposeAnchor();
        setScreenSubRowTransform(0);
        setLockedState(false);
      } else {
        const cellH = getCellHeightPx();
        const atBottom = activeBuf.viewportY >= activeBuf.baseY;
        virtualScrollTopPx = activeBuf.viewportY * cellH;
        anchoredSubRowPx = 0;
        setScreenSubRowTransform(0);
        setLockedState(!atBottom);
        if (!atBottom) updateAnchorForRow(activeBuf.viewportY);
      }
    }),
  );

  return {
    isScrollLocked: () => scrollLocked,
    getLinesFromBottom: () => {
      const buf = term.buffer.active;
      if (buf.type !== "normal" || !scrollLocked) return 0;
      return Math.max(0, buf.baseY - buf.viewportY);
    },
    restoreLinesFromBottom: (linesFromBottom: number) => {
      const buf = term.buffer.active;
      if (buf.type !== "normal" || linesFromBottom <= 0 || buf.baseY <= 0) {
        stopDiscreteEase();
        applyVirtualScrollTop(buf.baseY * getCellHeightPx(), true);
        return;
      }
      stopDiscreteEase();
      const targetRow = Math.max(0, buf.baseY - Math.round(linesFromBottom));
      applyVirtualScrollTop(targetRow * getCellHeightPx(), true);
    },
    scrollToBottom: () => {
      stopDiscreteEase();
      const buf = term.buffer.active;
      applyVirtualScrollTop(buf.baseY * getCellHeightPx(), true);
    },
    notifyUserInput: () => {
      if (term.options.scrollOnUserInput !== false && scrollLocked) {
        stopDiscreteEase();
        const buf = term.buffer.active;
        applyVirtualScrollTop(buf.baseY * getCellHeightPx(), true);
      }
    },
    syncAfterLayout: () => {
      const buf = term.buffer.active;
      if (buf.type !== "normal") {
        setScreenSubRowTransform(0);
        return;
      }
      const cellH = getCellHeightPx();
      if (!scrollLocked) {
        virtualScrollTopPx = buf.baseY * cellH;
        setScreenSubRowTransform(0);
      } else {
        const pinnedRow =
          anchorMarker && !anchorMarker.isDisposed && anchorMarker.line >= 0
            ? Math.min(anchorMarker.line, buf.baseY)
            : Math.min(buf.viewportY, buf.baseY);
        applyVirtualScrollTop(pinnedRow * cellH - anchoredSubRowPx, false);
      }
    },
    dispose: () => {
      disposed = true;
      stopDiscreteEase();
      disposeAnchor();
      mountEl.removeEventListener("wheel", handleWheelCapture, {
        capture: true,
      } as EventListenerOptions);
      for (const sub of subs) sub.dispose();
      subs.length = 0;
    },
  };
}
