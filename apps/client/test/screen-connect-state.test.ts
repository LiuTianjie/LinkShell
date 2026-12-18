import { describe, expect, it } from "vitest";
import {
  advanceScreenConnectStage,
  advanceScreenConnectState,
  createScreenConnectState,
  resetScreenConnectState,
  resolveScreenOverlayVisibility,
} from "../src/lib/screen-connect-state";

describe("unified screen connecting overlay state machine", () => {
  it("advances monotonically from connecting -> receiving -> live within a single mount attempt", () => {
    let state = createScreenConnectState(0);
    expect(state).toEqual({ attempt: 1, generation: 0, stage: "connecting" });

    state = advanceScreenConnectState(state, 0, "receiving");
    expect(state).toEqual({ attempt: 1, generation: 0, stage: "receiving" });

    // Backwards stage update on the same generation is ignored.
    expect(advanceScreenConnectState(state, 0, "connecting")).toBe(state);

    state = advanceScreenConnectState(state, 0, "live");
    expect(state).toEqual({ attempt: 1, generation: 0, stage: "live" });

    // Once live, earlier stages never reopen the connecting overlay.
    expect(advanceScreenConnectState(state, 0, "receiving")).toBe(state);
    expect(advanceScreenConnectState(state, 0, "connecting")).toBe(state);
    expect(advanceScreenConnectStage("live", "connecting")).toBe("live");
  });

  it("keeps the same overlay attempt key and stage across native -> standard -> relay fallbacks", () => {
    let state = createScreenConnectState(0);
    state = advanceScreenConnectState(state, 0, "receiving");

    // Native fails before first frame -> falls back to standard (generation 1).
    state = resetScreenConnectState(state, 1, { preserveLoading: true });
    expect(state).toEqual({ attempt: 1, generation: 1, stage: "receiving" });

    // Stale event from generation 0 is ignored.
    expect(advanceScreenConnectState(state, 0, "live")).toBe(state);

    // Standard WebRTC fails before first frame -> falls back to relay (generation 2).
    state = resetScreenConnectState(state, 2, { preserveLoading: true });
    expect(state).toEqual({ attempt: 1, generation: 2, stage: "receiving" });

    // First frame arrives on relay -> fades out once.
    state = advanceScreenConnectState(state, 2, "live");
    expect(state).toEqual({ attempt: 1, generation: 2, stage: "live" });
  });

  it("starts a fresh attempt on manual retry, computer switch, or post-live reconnect", () => {
    let state = createScreenConnectState(0);
    state = advanceScreenConnectState(state, 0, "live");

    // Post-live disconnect must start a fresh attempt even if preserveLoading were passed.
    state = resetScreenConnectState(state, 1, { preserveLoading: true });
    expect(state).toEqual({ attempt: 2, generation: 1, stage: "connecting" });

    // Explicit reset without preserveLoading starts a fresh attempt.
    state = advanceScreenConnectState(state, 1, "receiving");
    state = resetScreenConnectState(state, 2);
    expect(state).toEqual({ attempt: 3, generation: 2, stage: "connecting" });

    // If the lease moved forward outside an explicit reset (e.g. idle expiry while away),
    // advancing on the newer generation cleanly aligns to a new attempt.
    state = advanceScreenConnectState(state, 5, "receiving");
    expect(state).toEqual({ attempt: 4, generation: 5, stage: "receiving" });
  });

  it("never flashes a black gap across connecting -> online -> viewer -> fallback -> first frame", () => {
    // 1. User opens Remote Screen while computer link is still connecting (no viewer yet).
    const whileLinkConnecting = resolveScreenOverlayVisibility({
      routeActive: true,
      foreground: true,
      hasViewport: true,
      hasViewer: false,
      failure: null,
      status: "connecting",
      pictureReady: false,
    });
    expect(whileLinkConnecting).toEqual({
      routeVisible: true,
      surfaceVisible: false,
      loadingActive: true,
      fadeOutOnHide: false,
      showOverlay: true,
    });

    // 2. Computer comes online, screen.start is in flight.
    const whileStarting = resolveScreenOverlayVisibility({
      routeActive: true,
      foreground: true,
      hasViewport: true,
      hasViewer: false,
      failure: null,
      status: "online",
      pictureReady: false,
    });
    expect(whileStarting.loadingActive).toBe(true);
    expect(whileStarting.showOverlay).toBe(true);

    // 3. Viewer installs, negotiating transport before first frame.
    const whileNegotiating = resolveScreenOverlayVisibility({
      routeActive: true,
      foreground: true,
      hasViewport: true,
      hasViewer: true,
      failure: null,
      status: "online",
      pictureReady: false,
    });
    expect(whileNegotiating.loadingActive).toBe(true);
    expect(whileNegotiating.surfaceVisible).toBe(true);
    expect(whileNegotiating.showOverlay).toBe(true);

    // 4. Native falls back to standard: viewer briefly null while starting next viewer.
    // Loading overlay stays active continuously without unmounting.
    const duringFallback = resolveScreenOverlayVisibility({
      routeActive: true,
      foreground: true,
      hasViewport: true,
      hasViewer: false,
      failure: null,
      status: "online",
      pictureReady: false,
    });
    expect(duringFallback.loadingActive).toBe(true);
    expect(duringFallback.showOverlay).toBe(true);

    // 5. First actual video frame arrives -> fade out once.
    const whenLive = resolveScreenOverlayVisibility({
      routeActive: true,
      foreground: true,
      hasViewport: true,
      hasViewer: true,
      failure: null,
      status: "online",
      pictureReady: true,
    });
    expect(whenLive).toEqual({
      routeVisible: true,
      surfaceVisible: true,
      loadingActive: false,
      fadeOutOnHide: true,
      showOverlay: true,
    });
  });

  it("hides immediately without fading over errors, offline/locked states, or route exit", () => {
    const onFailure = resolveScreenOverlayVisibility({
      routeActive: true,
      foreground: true,
      hasViewport: true,
      hasViewer: false,
      failure: "屏幕连接已断开，请重新连接",
      status: "online",
      pictureReady: false,
    });
    expect(onFailure).toEqual({
      routeVisible: false,
      surfaceVisible: false,
      loadingActive: false,
      fadeOutOnHide: false,
      showOverlay: false,
    });

    const onLocked = resolveScreenOverlayVisibility({
      routeActive: true,
      foreground: true,
      hasViewport: true,
      hasViewer: false,
      failure: null,
      status: "locked",
      pictureReady: false,
    });
    expect(onLocked.loadingActive).toBe(false);
    expect(onLocked.showOverlay).toBe(false);

    const onOffline = resolveScreenOverlayVisibility({
      routeActive: true,
      foreground: true,
      hasViewport: true,
      hasViewer: false,
      failure: null,
      status: "offline",
      pictureReady: false,
    });
    expect(onOffline.loadingActive).toBe(false);
    expect(onOffline.showOverlay).toBe(false);

    // Even if hasViewer is transiently true for one frame when link flips offline/locked,
    // loading overlay must never mask the offline/locked screen.
    const onTransientOfflineWithViewer = resolveScreenOverlayVisibility({
      routeActive: true,
      foreground: true,
      hasViewport: true,
      hasViewer: true,
      failure: null,
      status: "offline",
      pictureReady: false,
    });
    expect(onTransientOfflineWithViewer).toEqual({
      routeVisible: true,
      surfaceVisible: false,
      loadingActive: false,
      fadeOutOnHide: false,
      showOverlay: false,
    });

    const onLeave = resolveScreenOverlayVisibility({
      routeActive: false,
      foreground: true,
      hasViewport: true,
      hasViewer: true,
      failure: null,
      status: "online",
      pictureReady: true,
    });
    expect(onLeave.loadingActive).toBe(false);
    expect(onLeave.fadeOutOnHide).toBe(false);
    expect(onLeave.showOverlay).toBe(false);
  });
});
