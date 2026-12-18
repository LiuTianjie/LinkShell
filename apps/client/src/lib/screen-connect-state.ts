export type ScreenConnectStage = "connecting" | "receiving" | "live";

const STAGE_RANK: Record<ScreenConnectStage, number> = { connecting: 0, receiving: 1, live: 2 };

/** Connection feedback only advances forward within one attempt so users never see backwards jumps. */
export function advanceScreenConnectStage(current: ScreenConnectStage, next: ScreenConnectStage): ScreenConnectStage {
  return STAGE_RANK[next] > STAGE_RANK[current] ? next : current;
}

export interface ScreenConnectState {
  /** Stable key for the single mounted connecting overlay; unchanged across internal fallbacks. */
  attempt: number;
  /** Lease generation associated with the current viewer/attempt. */
  generation: number;
  /** Monotonic stage within the current attempt. */
  stage: ScreenConnectStage;
}

export function createScreenConnectState(generation = 0): ScreenConnectState {
  return { attempt: 1, generation, stage: "connecting" };
}

/**
 * Advances the stage for the current generation while ignoring stale callbacks from older
 * generations. If the lease already moved to a newer generation outside an explicit reset,
 * starts a fresh attempt aligned to that generation.
 */
export function advanceScreenConnectState(
  state: ScreenConnectState,
  generation: number,
  next: ScreenConnectStage,
): ScreenConnectState {
  if (generation < state.generation) return state;
  if (generation > state.generation) {
    return { attempt: state.attempt + 1, generation, stage: next };
  }
  const stage = advanceScreenConnectStage(state.stage, next);
  if (stage === state.stage) return state;
  return { ...state, stage };
}

/**
 * Moves the connection state machine onto a new lease generation.
 *
 * When `preserveLoading` is true and the previous attempt had not yet reached `"live"`
 * (for example during `native -> standard -> relay` fallback, legacy target reset, or a brief
 * `status === "connecting"` hiccup before the first frame), the existing `attempt` key and
 * monotonic stage are kept so the loading overlay stays mounted without flashing or resetting.
 */
export function resetScreenConnectState(
  state: ScreenConnectState,
  nextGeneration: number,
  options?: { preserveLoading?: boolean },
): ScreenConnectState {
  if (options?.preserveLoading && state.stage !== "live") {
    if (state.generation === nextGeneration) return state;
    return { attempt: state.attempt, generation: nextGeneration, stage: state.stage };
  }
  return { attempt: state.attempt + 1, generation: nextGeneration, stage: "connecting" };
}

export interface ScreenOverlayVisibility {
  /** Route is active, app is in foreground, and no terminal error is displayed. */
  routeVisible: boolean;
  /** Live video/viewer surface can be shown behind or after the loading overlay. */
  surfaceVisible: boolean;
  /** Unified connecting overlay should remain active (opaque, interactive for back/retry). */
  loadingActive: boolean;
  /** True only when the connecting overlay should fade out smoothly into live video. */
  fadeOutOnHide: boolean;
  /** Outer persistent overlay container should be visible and interactive. */
  showOverlay: boolean;
}

/**
 * Computes unified visibility for the persistent screen surface and its single connecting overlay.
 *
 * Keeping loading ownership here prevents double overlays (`ScreenScreen` vs `ScreenSessionProvider`),
 * black gaps while `status === "connecting"`, and fade-out bleed over error/offline screens or other routes.
 */
export function resolveScreenOverlayVisibility(params: {
  routeActive: boolean;
  foreground: boolean;
  hasViewport: boolean;
  hasViewer: boolean;
  failure: string | null;
  status: string;
  pictureReady: boolean;
}): ScreenOverlayVisibility {
  const { routeActive, foreground, hasViewport, hasViewer, failure, status, pictureReady } = params;
  const routeVisible = routeActive && foreground && !failure;
  const surfaceVisible = routeVisible && hasViewer && status === "online";
  const canConnect = status === "online" || status === "connecting";
  const loadingActive = routeVisible && !pictureReady && canConnect;
  const showOverlay = hasViewport && (surfaceVisible || loadingActive);
  const fadeOutOnHide = routeVisible && pictureReady;
  return { routeVisible, surfaceVisible, loadingActive, fadeOutOnHide, showOverlay };
}
