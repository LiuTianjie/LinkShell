import { describe, expect, it } from "vitest";
import { buildScreenViewerQuery, initialScreenPlayback, mobileScreenMatch, resolveScreenPlaybackFailure, screenPlayback } from "../src/lib/screen-playback";

describe("automatic screen playback", () => {
  it("starts with the native receiver where available, otherwise the standard receiver", () => {
    expect(initialScreenPlayback(true).mode).toBe("native");
    expect(initialScreenPlayback(false).mode).toBe("standard");
  });

  it("tries standard video before the relay and does not loop after the last route", () => {
    let state = initialScreenPlayback(true);
    state = screenPlayback(state, { type: "unavailable", mode: "native", generation: 0 });
    expect(state.mode).toBe("standard");
    expect(screenPlayback(state, { type: "unavailable", mode: "native", generation: 0 })).toBe(state);
    state = screenPlayback(state, { type: "unavailable", mode: "standard", generation: 0 });
    expect(state.mode).toBe("relay");
    expect(screenPlayback(state, { type: "unavailable", mode: "relay", generation: 0 })).toBe(state);
  });

  it("retries the native path on a new attempt while ignoring callbacks from the old attempt", () => {
    let state = initialScreenPlayback(true);
    state = screenPlayback(state, { type: "unavailable", mode: "native", generation: 0 });
    state = screenPlayback(state, { type: "restart", nativeAvailable: true });
    expect(state).toEqual({ mode: "native", generation: 1 });
    expect(screenPlayback(state, { type: "unavailable", mode: "native", generation: 0 })).toBe(state);
    expect(screenPlayback(state, { type: "unavailable", mode: "standard", generation: 0 })).toBe(state);
  });

  it("reuses the same playback mode after a live drop instead of downgrading native to WebView", () => {
    const base = { takenMessage: "taken", idleMessage: "idle" };
    // Startup failure still falls back native -> standard -> relay -> failure.
    expect(resolveScreenPlaybackFailure({ ...base, failedPlayback: "native", wasLive: false, canAutoReconnect: true })).toEqual({
      nextPlayback: "standard",
    });
    // Mid-session drop after live video reconnects on the same path (e.g. after background suspension).
    expect(resolveScreenPlaybackFailure({ ...base, failedPlayback: "native", wasLive: true, canAutoReconnect: true })).toEqual({
      nextPlayback: "native",
    });
    expect(resolveScreenPlaybackFailure({ ...base, failedPlayback: "relay", wasLive: true, canAutoReconnect: true })).toEqual({
      nextPlayback: "relay",
    });
    // Explicit remote termination never auto-reconnects or falls back.
    expect(resolveScreenPlaybackFailure({ ...base, failedPlayback: "native", description: "taken", wasLive: true, canAutoReconnect: true })).toEqual({
      failure: "taken",
    });
    expect(resolveScreenPlaybackFailure({ ...base, failedPlayback: "native", description: "idle", wasLive: true, canAutoReconnect: true })).toEqual({
      failure: "idle",
    });
    // Exhausted auto-reconnect budget falls back safely instead of looping forever.
    expect(resolveScreenPlaybackFailure({ ...base, failedPlayback: "native", wasLive: true, canAutoReconnect: false })).toEqual({
      nextPlayback: "standard",
    });
  });

  it("matches tablet/iPad aspect ratio without reshaping narrow phone displays", () => {
    // iPad Pro 13" landscape
    expect(mobileScreenMatch({ width: 1366, height: 1024, scale: 2 }, { width: 1366, height: 1024, scale: 2 })).toBe("1366x1024@2");
    // iPad Pro 11" started in portrait before entering fullscreen landscape
    expect(mobileScreenMatch({ width: 834, height: 1194, scale: 2 }, { width: 834, height: 1194, scale: 2 })).toBe("1194x834@2");
    // iPad Stage Manager custom landscape window
    expect(mobileScreenMatch({ width: 1000, height: 750, scale: 2 }, { width: 1366, height: 1024, scale: 2 })).toBe("1000x750@2");
    // iPhone Pro Max (portrait or landscape) never triggers desktop resolution matching
    expect(mobileScreenMatch({ width: 440, height: 956, scale: 3 }, { width: 440, height: 956, scale: 3 })).toBeUndefined();
    expect(mobileScreenMatch({ width: 956, height: 440, scale: 3 }, { width: 956, height: 440, scale: 3 })).toBeUndefined();
  });

  it("includes match query parameter when tablet resolution matching is enabled", () => {
    const query = buildScreenViewerQuery({
      token: "tok",
      playback: "native",
      display: 0,
      width: "1920",
      mode: "trackpad",
      via: "direct",
      isDirectComputer: false,
      pacing: "immediate",
      audio: false,
      match: "1366x1024@2",
    });
    expect(query.get("match")).toBe("1366x1024@2");
  });
});
