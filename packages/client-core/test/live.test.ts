import { describe, expect, it, vi } from "vitest";
import { RPC_METHOD_NOT_FOUND, RpcError, type LiveMemorySnapshot } from "@linkshell/wire";
import {
  LIVE_TRANSCRIPT_LIMIT,
  applyOptimisticBargeIn,
  emptyLiveState,
  isLiveMemoryUnsupportedError,
  isLiveSessionActive,
  reduceLiveAudioFlush,
  reduceLiveCapabilities,
  reduceLiveConfirmRequired,
  reduceLiveMemory,
  reduceLiveOverlay,
  reduceLiveStarted,
  reduceLiveState,
  reduceLiveTranscript,
  reduceLiveUsage,
  resetLiveSession,
} from "../src/live.js";
import type { HostLink } from "../src/host-link.js";
import { createClientStore } from "../src/store.js";

describe("client-core live reducers", () => {
  it("tracks start, state transitions, and clears overlays on override/privacy/stop", () => {
    let state = emptyLiveState();
    expect(isLiveSessionActive(state)).toBe(false);

    state = reduceLiveStarted(state, {
      liveId: "live-1",
      displayId: "1",
      state: "tutor",
      mode: "tutor",
      epoch: 1,
      provider: "gemini-live",
      model: "models/gemini-4-live",
    });
    expect(isLiveSessionActive(state)).toBe(true);
    expect(state.epoch).toBe(1);

    state = reduceLiveOverlay(state, {
      liveId: "live-1",
      epoch: 1,
      seq: 1,
      items: [{ k: "cursor", x: 0.4, y: 0.6, s: "move" }],
    });
    expect(state.overlayItems).toHaveLength(1);

    state = reduceLiveState(state, {
      liveId: "live-1",
      state: "paused_privacy",
      mode: "tutor",
      epoch: 1,
      displayId: "1",
      privacyReason: "password_app",
    });
    expect(state.privacyReason).toBe("password_app");
    expect(state.overlayItems).toHaveLength(0);

    state = resetLiveSession(state);
    expect(state.liveId).toBeUndefined();
    expect(state.state).toBe("idle");
  });

  it("rejects stale overlay packets by epoch and sequence", () => {
    let state = reduceLiveStarted(emptyLiveState(), {
      liveId: "live-1",
      displayId: "1",
      state: "active",
      mode: "copilot",
      epoch: 4,
      provider: "gemini-live",
      model: "models/gemini-4-live",
    });

    state = reduceLiveOverlay(state, {
      liveId: "live-1",
      epoch: 3,
      seq: 99,
      items: [{ k: "cursor", x: 0.1, y: 0.1 }],
    });
    expect(state.overlayItems).toHaveLength(0);

    state = reduceLiveOverlay(state, {
      liveId: "live-1",
      epoch: 4,
      seq: 2,
      items: [{ k: "cursor", x: 0.5, y: 0.5 }],
    });
    expect(state.overlaySeq).toBe(2);

    state = reduceLiveOverlay(state, {
      liveId: "live-1",
      epoch: 4,
      seq: 2,
      items: [{ k: "cursor", x: 0.9, y: 0.9 }],
    });
    expect(state.overlayItems[0]).toMatchObject({ k: "cursor", x: 0.5, y: 0.5 });

    state = reduceLiveOverlay(state, {
      liveId: "other-session",
      epoch: 9,
      seq: 1,
      items: [{ k: "cursor", x: 0.2, y: 0.2 }],
    });
    expect(state.epoch).toBe(4);
  });

  it("applies optimistic barge-in immediately and increments epoch", () => {
    let state = reduceLiveStarted(emptyLiveState(), {
      liveId: "live-1",
      displayId: "1",
      state: "active",
      mode: "copilot",
      epoch: 2,
      provider: "gemini-live",
      model: "models/gemini-4-live",
    });
    state = reduceLiveOverlay(state, {
      liveId: "live-1",
      epoch: 2,
      seq: 1,
      items: [{ k: "box", id: "b1", r: [0.1, 0.1, 0.2, 0.2] }],
    });

    state = applyOptimisticBargeIn(state, "human_input");
    expect(state.state).toBe("human_override");
    expect(state.epoch).toBe(3);
    expect(state.audioEpoch).toBe(1);
    expect(state.overlayItems).toHaveLength(0);

    const lateOverlay = reduceLiveOverlay(state, {
      liveId: "live-1",
      epoch: 2,
      seq: 5,
      items: [{ k: "cursor", x: 0.3, y: 0.3 }],
    });
    expect(lateOverlay.overlayItems).toHaveLength(0);
  });

  it("deduplicates transcript entries by id and caps length", () => {
    let state = reduceLiveStarted(emptyLiveState(), {
      liveId: "live-1",
      displayId: "1",
      state: "tutor",
      mode: "tutor",
      epoch: 1,
      provider: "gemini-live",
      model: "models/gemini-4-live",
    });

    state = reduceLiveTranscript(state, {
      liveId: "live-1",
      id: "t1",
      role: "assistant",
      text: "正在查看",
      final: false,
      ts: 1,
    });
    state = reduceLiveTranscript(state, {
      liveId: "live-1",
      id: "t1",
      role: "assistant",
      text: "正在查看按钮位置",
      final: true,
      ts: 2,
    });
    expect(state.transcript).toHaveLength(1);
    expect(state.transcript[0]?.text).toBe("正在查看按钮位置");

    for (let i = 0; i < LIVE_TRANSCRIPT_LIMIT + 10; i++) {
      state = reduceLiveTranscript(state, {
        liveId: "live-1",
        id: `m-${i}`,
        role: "user",
        text: `msg ${i}`,
        final: true,
        ts: 10 + i,
      });
    }
    expect(state.transcript).toHaveLength(LIVE_TRANSCRIPT_LIMIT);
    expect(state.transcript[0]?.id).toBe("m-10");
  });

  it("handles confirm, usage, audioFlush, and capabilities updates", () => {
    let state = reduceLiveCapabilities(emptyLiveState(), {
      supported: true,
      axTrusted: true,
      recording: true,
      profiles: [{ id: "gemini", label: "Gemini 4 Live", provider: "gemini-live", model: "models/gemini-4-live", configured: true }],
      defaultProfileId: "gemini",
      activeLiveId: "live-1",
      activeState: "active",
      activeMode: "copilot",
    });
    expect(state.supported).toBe(true);
    expect(state.liveId).toBe("live-1");

    state = reduceLiveConfirmRequired(state, {
      liveId: "live-1",
      actionId: "a1",
      summary: "点击删除按钮",
      reason: "destructive_action",
      actionKind: "ax_press",
    });
    expect(state.state).toBe("awaiting_confirm");
    expect(state.pendingConfirm?.actionId).toBe("a1");

    state = reduceLiveUsage(state, {
      liveId: "live-1",
      inputTokens: 100,
      outputTokens: 50,
      framesSent: 3,
      estimatedUsd: 0.012,
      budgetUsd: 1,
      elapsedSec: 12,
    });
    expect(state.usage?.estimatedUsd).toBe(0.012);

    state = reduceLiveAudioFlush(state, { liveId: "live-1", audioEpoch: 5 });
    expect(state.audioEpoch).toBe(5);
    state = reduceLiveAudioFlush(state, { liveId: "live-1", audioEpoch: 3 });
    expect(state.audioEpoch).toBe(5);
  });

  it("preserves overlays and avoids human_override on voice interrupt, and clears zombie sessions on capabilities", () => {
    let state = reduceLiveStarted(emptyLiveState(), {
      liveId: "live-1",
      displayId: "1",
      state: "active",
      mode: "copilot",
      epoch: 2,
      provider: "gemini-live",
      model: "models/gemini-4-live",
    });
    state = reduceLiveState(state, {
      liveId: "live-1",
      state: "active",
      activity: "speaking",
      mode: "copilot",
      epoch: 2,
      displayId: "1",
    });
    state = reduceLiveOverlay(state, {
      liveId: "live-1",
      epoch: 2,
      seq: 1,
      items: [{ k: "path", id: "p1", pts: [[0.1, 0.1], [0.5, 0.5]] }],
    });

    // Casual voice interrupt only bumps audioEpoch & shifts speaking -> listening
    state = applyOptimisticBargeIn(state, "voice");
    expect(state.state).toBe("active");
    expect(state.activity).toBe("listening");
    expect(state.epoch).toBe(2);
    expect(state.audioEpoch).toBe(1);
    expect(state.overlayItems).toHaveLength(1);

    // Human override clears stale activity and recovers cleanly to active/listening
    state = reduceLiveState(state, {
      liveId: "live-1",
      state: "human_override",
      mode: "copilot",
      epoch: 3,
      displayId: "1",
    });
    expect(state.state).toBe("human_override");
    expect(state.activity).toBeUndefined();
    state = reduceLiveState(state, {
      liveId: "live-1",
      state: "active",
      mode: "copilot",
      epoch: 3,
      displayId: "1",
    });
    expect(state.state).toBe("active");
    expect(state.activity).toBe("listening");

    // Reconnect capabilities reporting no activeLiveId clears stale active session
    state = reduceLiveCapabilities(state, {
      supported: true,
      axTrusted: true,
      recording: true,
      profiles: [],
    });
    expect(isLiveSessionActive(state)).toBe(false);
    expect(state.liveId).toBeUndefined();
    expect(state.state).toBe("idle");
  });

  it("preserves early state/transcript when reduceLiveStarted resolves for the same session", () => {
    let state = reduceLiveState(emptyLiveState(), {
      liveId: "live-9",
      state: "active",
      activity: "thinking",
      mode: "copilot",
      epoch: 2,
      displayId: "0",
    });
    state = reduceLiveTranscript(state, {
      liveId: "live-9",
      id: "t-1",
      role: "assistant",
      text: "好的",
      final: true,
      ts: 1,
    });
    state = reduceLiveStarted(state, {
      liveId: "live-9",
      displayId: "0",
      state: "active",
      mode: "copilot",
      epoch: 1,
      provider: "gemini-live",
      model: "models/gemini-4-live",
    });
    expect(state.epoch).toBe(2);
    expect(state.activity).toBe("thinking");
    expect(state.transcript).toHaveLength(1);
  });

  it("reduces live memory snapshots and preserves memory across session resets", () => {
    const snap: LiveMemorySnapshot = {
      needsPrompt: true,
      prompted: false,
      optedIn: false,
      includeBookmarks: false,
      scanning: false,
      markdown: "",
      counts: { projects: 0, apps: 0, urls: 0, bookmarks: 0, total: 0 },
    };

    let state = reduceLiveMemory(emptyLiveState(), snap);
    expect(state.memory?.needsPrompt).toBe(true);
    expect(state.memory?.counts).not.toBe(snap.counts);

    state = reduceLiveStarted(state, {
      liveId: "live-m1",
      displayId: "0",
      state: "active",
      mode: "copilot",
      epoch: 1,
      provider: "gemini-live",
      model: "models/gemini-4-live",
    });
    state = resetLiveSession(state);
    expect(state.liveId).toBeUndefined();
    expect(state.memory?.needsPrompt).toBe(true);

    state = reduceLiveMemory(state, undefined);
    expect(state.memory).toBeUndefined();
  });

  it("detects unsupported live.memory errors accurately", () => {
    expect(isLiveMemoryUnsupportedError(new RpcError(RPC_METHOD_NOT_FOUND, "not found"))).toBe(true);
    expect(isLiveMemoryUnsupportedError(RpcError.app("host_outdated", "old host"))).toBe(true);
    expect(isLiveMemoryUnsupportedError(RpcError.app("not_supported", "unsupported"))).toBe(true);
    expect(isLiveMemoryUnsupportedError(RpcError.app("internal", "boom"))).toBe(false);
    expect(isLiveMemoryUnsupportedError(new Error("network"))).toBe(false);
  });

  it("fetches live.memory.get alongside liveCapabilities, ignores old hosts, and handles scan/set/notifications", async () => {
    const listeners = new Map<string, Set<(params: unknown) => void>>();
    const calls: Array<{ method: string; params: unknown }> = [];
    let memoryMode: "ok" | "outdated" | "not_supported" = "ok";

    const initialMemory: LiveMemorySnapshot = {
      needsPrompt: true,
      prompted: false,
      optedIn: false,
      includeBookmarks: false,
      scanning: false,
      markdown: "",
      counts: { projects: 0, apps: 0, urls: 0, bookmarks: 0, total: 0 },
    };

    const mockLink = {
      status: "online",
      url: "ws://127.0.0.1:7878",
      start: vi.fn(),
      stop: vi.fn(),
      unlock: vi.fn(),
      subscribe: vi.fn(),
      unsubscribe: vi.fn(),
      onStatus: vi.fn(() => () => {}),
      onEvent: vi.fn(() => () => {}),
      onEvents: vi.fn(() => () => {}),
      onSummary: vi.fn(() => () => {}),
      onOnline: vi.fn(() => () => {}),
      onRestored: vi.fn(() => () => {}),
      on: vi.fn((name: string, fn: (params: unknown) => void) => {
        let set = listeners.get(name);
        if (!set) listeners.set(name, (set = new Set()));
        set.add(fn);
        return () => set?.delete(fn);
      }),
      call: vi.fn(async (method: string, params: unknown) => {
        calls.push({ method, params });
        if (method === "live.capabilities") {
          return {
            supported: true,
            axTrusted: true,
            recording: true,
            profiles: [],
          };
        }
        if (method === "live.memory.get") {
          if (memoryMode === "outdated") throw RpcError.app("host_outdated", "old host");
          if (memoryMode === "not_supported") throw RpcError.app("not_supported", "not supported");
          return initialMemory;
        }
        if (method === "live.memory.scan") {
          const p = params as { includeBookmarks?: boolean };
          return {
            ...initialMemory,
            needsPrompt: false,
            prompted: true,
            optedIn: true,
            includeBookmarks: Boolean(p?.includeBookmarks),
            scanning: true,
          };
        }
        if (method === "live.memory.set") {
          const p = params as { dismissed?: boolean; markdown?: string; clear?: boolean };
          return {
            ...initialMemory,
            needsPrompt: false,
            prompted: true,
            optedIn: Boolean(p.markdown && !p.clear),
            markdown: p.clear ? "" : (p.markdown ?? ""),
          };
        }
        return {};
      }),
    } as unknown as HostLink;

    const emit = (name: string, payload: unknown) => {
      for (const fn of listeners.get(name) ?? []) fn(payload);
    };

    const store = createClientStore(mockLink);
    await store.getState().liveCapabilities();
    await vi.waitFor(() => {
      expect(store.getState().live.memory?.needsPrompt).toBe(true);
    });
    expect(calls.some((c) => c.method === "live.memory.get")).toBe(true);

    // Scan starts in background, then live.memory notification delivers completion counts
    await store.getState().liveMemoryScan({ includeBookmarks: true, background: true });
    expect(store.getState().live.memory?.scanning).toBe(true);
    expect(store.getState().live.memory?.needsPrompt).toBe(false);
    expect(store.getState().live.memory?.includeBookmarks).toBe(true);

    emit("live.memory", {
      needsPrompt: false,
      prompted: true,
      optedIn: true,
      includeBookmarks: true,
      scanning: false,
      markdown: "# Dive Memory\n- LinkShell",
      counts: { projects: 4, apps: 6, urls: 3, bookmarks: 12, total: 25 },
      lastScanAt: 1_700_000_000_000,
    } satisfies LiveMemorySnapshot);
    expect(store.getState().live.memory?.scanning).toBe(false);
    expect(store.getState().live.memory?.counts.projects).toBe(4);
    expect(store.getState().live.memory?.counts.apps).toBe(6);

    // Manual edit via liveMemorySet
    await store.getState().liveMemorySet({ markdown: "# Custom\n- [pin] LinkShell" });
    expect(store.getState().live.memory?.markdown).toContain("[pin] LinkShell");

    // Old host returning host_outdated / not_supported must fail silently and return undefined
    memoryMode = "outdated";
    await expect(store.getState().liveMemoryGet()).resolves.toBeUndefined();
    expect(store.getState().live.memory).toBeUndefined();

    memoryMode = "not_supported";
    await expect(store.getState().liveCapabilities()).resolves.toMatchObject({ supported: true });
    await expect(store.getState().liveMemoryGet()).resolves.toBeUndefined();
  });
});
