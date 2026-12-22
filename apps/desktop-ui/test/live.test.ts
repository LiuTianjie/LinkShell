// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostLink } from "@linkshell/client-core";
import { RpcError, type LiveMemorySnapshot } from "@linkshell/wire";
import {
  LIVE_DEFAULT_PROFILE_PRESETS,
  createDoubleEscDetector,
  createLiveController,
  shouldAcceptOverlayFrame,
} from "../src/core/live-store";
import { setDesktopLocalePreference } from "../src/core/i18n";
import {
  LiveHud,
  LiveOverlaySvg,
  LiveSettingsPopover,
  LiveToolbarButton,
  stepCriticallyDampedSpring,
} from "../src/features/remote";
import { sanitizeSvgMarkup } from "../src/features/remote/LiveOverlaySvg";
import {
  base64ToUint8,
  downsampleTo16k,
  float32ToPcm16,
  pcm16ToFloat32,
  uint8ToBase64,
} from "../src/features/remote/LiveWebAudio";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The dock renders the settings popover on every render of its own, so counting the popover's
// renders counts the dock's.
const dockRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/features/remote/LiveSettingsPopover", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/features/remote/LiveSettingsPopover")>();
  function CountedLiveSettingsPopover(props: Parameters<typeof actual.LiveSettingsPopover>[0]) {
    dockRenders.count += 1;
    return actual.LiveSettingsPopover(props);
  }
  return { ...actual, LiveSettingsPopover: CountedLiveSettingsPopover };
});

interface MockLink {
  link: HostLink;
  calls: Array<{ method: string; params: unknown }>;
  emit: (event: string, payload: unknown) => void;
}

function createMockLink(
  handler?: (method: string, params: unknown) => Promise<unknown>,
): MockLink {
  const listeners = new Map<string, Set<(params: unknown) => void>>();
  const calls: Array<{ method: string; params: unknown }> = [];

  const link = {
    call: vi.fn(async (method: string, params: unknown) => {
      calls.push({ method, params });
      if (handler) return handler(method, params);
      switch (method) {
        case "live.capabilities":
          return {
            supported: true,
            axTrusted: true,
            recording: true,
            profiles: [
              {
                id: "gemini-4-live",
                label: "Gemini 4 Live",
                provider: "gemini-live",
                model: "models/gemini-4-live",
                configured: true,
                keySource: "keychain",
                hint: "••••9f2a",
                supportsVoice: true,
              },
            ],
            defaultProfileId: "gemini-4-live",
          };
        case "live.profiles.get":
          return {
            profiles: [
              {
                id: "gemini-4-live",
                label: "Gemini 4 Live",
                provider: "gemini-live",
                model: "models/gemini-4-live",
                configured: true,
                keySource: "keychain",
                hint: "••••9f2a",
                supportsVoice: true,
              },
            ],
            defaultProfileId: "gemini-4-live",
          };
        case "live.start": {
          const requestedMode = (params as { mode?: "tutor" | "copilot" })?.mode ?? "tutor";
          return {
            liveId: "live-1",
            displayId: "0",
            state: requestedMode === "tutor" ? "tutor" : "active",
            mode: requestedMode,
            epoch: 2,
            provider: "gemini-live",
            model: "models/gemini-4-live",
          };
        }
        case "live.mode": {
          const mode = (params as { mode: "tutor" | "copilot" }).mode;
          return { ok: true, mode, state: mode === "tutor" ? "tutor" : "active" };
        }
        case "live.bargeIn":
          return { ok: true, epoch: 10 };
        case "live.secret.set":
          return { ok: true, configured: true, hint: "••••1234" };
        case "live.memory.get":
          return {
            needsPrompt: true,
            prompted: false,
            optedIn: false,
            includeBookmarks: false,
            scanning: false,
            markdown: "",
            counts: { projects: 0, apps: 0, urls: 0, bookmarks: 0, total: 0 },
          } satisfies LiveMemorySnapshot;
        case "live.memory.scan": {
          const p = params as { includeBookmarks?: boolean } | undefined;
          return {
            needsPrompt: false,
            prompted: true,
            optedIn: true,
            includeBookmarks: Boolean(p?.includeBookmarks),
            scanning: true,
            markdown: "",
            counts: { projects: 0, apps: 0, urls: 0, bookmarks: 0, total: 0 },
          } satisfies LiveMemorySnapshot;
        }
        case "live.memory.set": {
          const p = params as {
            markdown?: string;
            dismissed?: boolean;
            clear?: boolean;
            includeBookmarks?: boolean;
          } | undefined;
          return {
            needsPrompt: false,
            prompted: true,
            optedIn: !p?.dismissed && !p?.clear,
            includeBookmarks: Boolean(p?.includeBookmarks),
            scanning: false,
            markdown: p?.clear ? "" : (p?.markdown ?? ""),
            counts: p?.clear
              ? { projects: 0, apps: 0, urls: 0, bookmarks: 0, total: 0 }
              : { projects: 2, apps: 3, urls: 1, bookmarks: 0, total: 6 },
          } satisfies LiveMemorySnapshot;
        }
        default:
          return { ok: true };
      }
    }),
    on: vi.fn((name: string, fn: (params: unknown) => void) => {
      let set = listeners.get(name);
      if (!set) {
        set = new Set();
        listeners.set(name, set);
      }
      set.add(fn);
      return () => {
        set?.delete(fn);
      };
    }),
  } as unknown as HostLink;

  return {
    link,
    calls,
    emit(event: string, payload: unknown) {
      const set = listeners.get(event);
      if (!set) return;
      for (const fn of set) fn(payload);
    },
  };
}

describe("live-store", () => {
  it("loads capabilities, starts session, switches modes, and stops cleanly", async () => {
    const mock = createMockLink();
    const ctrl = createLiveController();
    ctrl.attachLink(mock.link, { nativeAudioChannel: true });

    const caps = await ctrl.loadCapabilities();
    expect(caps?.supported).toBe(true);
    expect(ctrl.getState().selectedProfileId).toBe("gemini-4-live");

    const started = await ctrl.start({ display: "0", mode: "tutor" });
    expect(started).toBe(true);
    expect(ctrl.getState().liveId).toBe("live-1");
    expect(ctrl.getState().state).toBe("tutor");
    expect(ctrl.getState().epoch).toBe(2);

    await ctrl.setMode("copilot");
    expect(ctrl.getState().mode).toBe("copilot");
    expect(ctrl.getState().state).toBe("active");

    await ctrl.stop();
    expect(ctrl.getState().state).toBe("idle");
    expect(ctrl.getState().liveId).toBeUndefined();
    expect(mock.calls.some((c) => c.method === "live.stop")).toBe(true);
  });

  it("filters stale overlay frames by epoch and seq monotonicity", () => {
    expect(
      shouldAcceptOverlayFrame(
        { minAcceptedEpoch: 3, overlayEpoch: 3, overlaySeq: 5 },
        { epoch: 2, seq: 99 },
      ),
    ).toBe(false);
    expect(
      shouldAcceptOverlayFrame(
        { minAcceptedEpoch: 3, overlayEpoch: 3, overlaySeq: 5 },
        { epoch: 3, seq: 5 },
      ),
    ).toBe(false);
    expect(
      shouldAcceptOverlayFrame(
        { minAcceptedEpoch: 3, overlayEpoch: 3, overlaySeq: 5 },
        { epoch: 3, seq: 6 },
      ),
    ).toBe(true);
    expect(
      shouldAcceptOverlayFrame(
        { minAcceptedEpoch: 3, overlayEpoch: 3, overlaySeq: 5 },
        { epoch: 4, seq: 1 },
      ),
    ).toBe(true);
  });

  it("preempts optimistically on barge-in, flushes audio, and drops stale in-flight overlays", async () => {
    const mock = createMockLink();
    const ctrl = createLiveController();
    const overlays: Array<{ epoch: number; dimmed: boolean; items: unknown[] }> = [];
    const flushes: number[] = [];

    ctrl.attachLink(mock.link, {
      onOverlay: (frame) => overlays.push(frame),
      onAudioFlush: (flush) => flushes.push(flush.audioEpoch),
    });
    await ctrl.start({ mode: "copilot" });

    mock.emit("live.overlay", {
      liveId: "live-1",
      epoch: 3,
      seq: 1,
      items: [{ k: "cursor", x: 0.4, y: 0.5, s: "move", label: "Run" }],
    });
    expect(ctrl.getState().overlayEpoch).toBe(3);

    await ctrl.bargeIn("human_input");
    expect(ctrl.getState().state).toBe("human_override");
    expect(ctrl.getState().minAcceptedEpoch).toBeGreaterThanOrEqual(4);
    expect(flushes.length).toBeGreaterThanOrEqual(1);
    expect(overlays[overlays.length - 1]?.dimmed).toBe(true);

    // Late overlay from epoch 3 must be dropped.
    mock.emit("live.overlay", {
      liveId: "live-1",
      epoch: 3,
      seq: 99,
      items: [{ k: "cursor", x: 0.9, y: 0.9 }],
    });
    expect(ctrl.getState().overlayEpoch).toBe(4);
  });

  it("tracks DiveActivity, preserves overlays on voice interrupt, and clears stale session on capabilities", async () => {
    const mock = createMockLink();
    const ctrl = createLiveController();
    const flushes: number[] = [];
    ctrl.attachLink(mock.link, { onAudioFlush: (f) => flushes.push(f.audioEpoch) });

    await ctrl.start();
    expect(ctrl.getState().mode).toBe("copilot");
    expect(ctrl.getState().activity).toBe("listening");

    mock.emit("live.state", {
      liveId: "live-1",
      state: "active",
      activity: "speaking",
      mode: "copilot",
      epoch: 2,
      displayId: "0",
    });
    expect(ctrl.getState().activity).toBe("speaking");

    // Casual voice interrupt flushes audio ONLY — does not trigger human_override or bump overlay epoch
    await ctrl.bargeIn("voice");
    expect(ctrl.getState().state).toBe("active");
    expect(ctrl.getState().humanOverride).toBe(false);
    expect(ctrl.getState().activity).toBe("listening");
    expect(ctrl.getState().minAcceptedEpoch).toBe(2);
    expect(flushes.length).toBe(1);

    // Capabilities reporting no activeLiveId clears stale session cleanly
    await ctrl.loadCapabilities();
    expect(ctrl.getState().state).toBe("idle");
    expect(ctrl.getState().liveId).toBeUndefined();
  });

  it("handles confirmRequired and allow/deny flows plus transcript capping", async () => {
    const mock = createMockLink();
    const ctrl = createLiveController();
    ctrl.attachLink(mock.link);
    await ctrl.start({ mode: "copilot" });

    mock.emit("live.confirmRequired", {
      liveId: "live-1",
      actionId: "act-42",
      summary: "Delete build cache",
      reason: "Destructive action",
      actionKind: "click",
    });
    expect(ctrl.getState().state).toBe("awaiting_confirm");
    expect(ctrl.getState().pendingConfirm?.actionId).toBe("act-42");

    await ctrl.confirm("act-42", true, true);
    expect(ctrl.getState().pendingConfirm).toBeUndefined();
    expect(ctrl.getState().state).toBe("active");
    expect(mock.calls.find((c) => c.method === "live.confirm")?.params).toEqual({
      liveId: "live-1",
      actionId: "act-42",
      allow: true,
      rememberForSession: true,
    });

    for (let i = 0; i < 25; i += 1) {
      mock.emit("live.transcript", {
        liveId: "live-1",
        id: `t-${i}`,
        role: "assistant",
        text: `line ${i}`,
        final: true,
        ts: i,
      });
    }
    expect(ctrl.getState().transcripts.length).toBe(20);
    expect(ctrl.getState().transcripts[0]?.id).toBe("t-5");
  });

  it("never echoes apiKey into store state when saving secrets", async () => {
    const mock = createMockLink();
    const ctrl = createLiveController();
    ctrl.attachLink(mock.link);
    await ctrl.loadCapabilities();

    const secret = "AIza-SUPER-SECRET-TOKEN-9999";
    const result = await ctrl.setSecret("gemini-4-live", secret);
    expect(result.ok).toBe(true);
    expect(result.configured).toBe(true);
    expect(result.hint).toBe("••••1234");
    expect(JSON.stringify(ctrl.getState())).not.toContain(secret);
  });

  it("advertises only the supported Gemini Live preset", () => {
    expect(LIVE_DEFAULT_PROFILE_PRESETS[0]?.id).toBe("gemini-4-live");
    expect(LIVE_DEFAULT_PROFILE_PRESETS.map((p) => p.label)).toEqual([
      "Gemini 4 Live",
    ]);
  });

  it("manages Dive Memory lifecycle (load, scan, save, dismiss, clear, notification) and ignores old hosts", async () => {
    const mock = createMockLink();
    const ctrl = createLiveController();
    ctrl.attachLink(mock.link);

    await ctrl.loadCapabilities();
    await vi.waitFor(() => {
      expect(ctrl.getState().memory?.needsPrompt).toBe(true);
    });

    await ctrl.scanMemory({ includeBookmarks: true, background: true });
    expect(ctrl.getState().memory?.scanning).toBe(true);
    expect(ctrl.getState().memory?.includeBookmarks).toBe(true);
    expect(ctrl.getState().memory?.needsPrompt).toBe(false);

    mock.emit("live.memory", {
      needsPrompt: false,
      prompted: true,
      optedIn: true,
      includeBookmarks: true,
      scanning: false,
      markdown: "# Dive Memory\n- LinkShell",
      counts: { projects: 3, apps: 7, urls: 2, bookmarks: 5, total: 17 },
      lastScanAt: 1_700_000_000_000,
    } satisfies LiveMemorySnapshot);
    expect(ctrl.getState().memory?.scanning).toBe(false);
    expect(ctrl.getState().memory?.counts.projects).toBe(3);

    const saved = await ctrl.saveMemory("# Dive Memory\n- [pin] LinkShell", false);
    expect(saved).toBe(true);
    expect(ctrl.getState().memory?.markdown).toContain("[pin] LinkShell");

    const cleared = await ctrl.clearMemory();
    expect(cleared).toBe(true);
    expect(ctrl.getState().memory?.markdown).toBe("");

    // Graceful degradation on old hosts returning host_outdated / not_supported
    const oldMock = createMockLink(async (method) => {
      if (method === "live.memory.get") {
        throw RpcError.app("host_outdated", "old host");
      }
      return { supported: true, axTrusted: true, recording: true, profiles: [] };
    });
    const oldCtrl = createLiveController();
    oldCtrl.attachLink(oldMock.link);
    await expect(oldCtrl.loadMemory()).resolves.toBeUndefined();
    expect(oldCtrl.getState().memory).toBeUndefined();
    expect(oldCtrl.getState().memoryError).toBeUndefined();
  });
});

describe("double-Esc detector", () => {
  it("fires only when two presses happen within the 350ms window and resets", () => {
    const detect = createDoubleEscDetector(350);
    expect(detect(1000)).toBe(false);
    expect(detect(1500)).toBe(false); // 500ms apart -> no trigger
    expect(detect(1700)).toBe(true); // 200ms apart -> trigger
    expect(detect(1800)).toBe(false); // latched reset
  });
});

describe("LiveWebAudio helpers", () => {
  it("round-trips PCM16 float32 samples and base64 cleanly", () => {
    const input = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const pcm = float32ToPcm16(input);
    const decoded = pcm16ToFloat32(base64ToUint8(uint8ToBase64(pcm)));
    expect(decoded.length).toBe(input.length);
    expect(decoded[0]).toBeCloseTo(0, 3);
    expect(decoded[1]).toBeCloseTo(0.5, 3);
    expect(decoded[2]).toBeCloseTo(-0.5, 3);
    expect(decoded[3]).toBeCloseTo(1, 3);
    expect(decoded[4]).toBeCloseTo(-1, 3);
  });

  it("downsamples 48kHz audio to 16kHz at a 3:1 ratio", () => {
    const src = new Float32Array(480).fill(0.25);
    const out = downsampleTo16k(src, 48_000, 16_000);
    expect(out.length).toBe(160);
    expect(out[0]).toBeCloseTo(0.25, 4);
  });
});

describe("LiveOverlaySvg critically-damped spring", () => {
  it("converges smoothly without overshooting and settles to idle", () => {
    const axis = { pos: 0, vel: 0, target: 200 };
    let settled = false;
    for (let i = 0; i < 120; i += 1) {
      settled = stepCriticallyDampedSpring(axis, 24, 1 / 120);
      expect(axis.pos).toBeLessThanOrEqual(200.01);
      if (settled) break;
    }
    expect(settled).toBe(true);
    expect(axis.pos).toBe(200);
    expect(axis.vel).toBe(0);
  });
});

describe("LiveHud & LiveSettingsPopover", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    setDesktopLocalePreference("en");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    setDesktopLocalePreference("zh");
  });

  it("renders Dive LiveToolbarButton and single-mode Dive LiveHud dock with activity & confirm toast", async () => {
    const mock = createMockLink();
    const ctrl = createLiveController();
    ctrl.attachLink(mock.link);

    await act(async () => {
      root.render(createElement(LiveToolbarButton, { active: false, onClick: () => {} }));
    });
    expect(container.textContent).toContain("Dive");

    await act(async () => {
      await ctrl.start();
      root.render(createElement(LiveHud, { controller: ctrl, useNativeMetal: true }));
    });

    const anchor = container.querySelector(".ls-live-hud-anchor");
    expect(anchor?.hasAttribute("data-native-overlay")).toBe(true);
    expect(container.textContent).toContain("Dive · Listening");
    expect(container.textContent).not.toContain("Tutor");
    expect(container.textContent).not.toContain("Copilot");

    await act(async () => {
      mock.emit("live.state", {
        liveId: "live-1",
        state: "active",
        activity: "acting",
        mode: "copilot",
        epoch: 2,
        displayId: "0",
      });
    });
    expect(container.textContent).toContain("Dive · Acting");

    await act(async () => {
      mock.emit("live.confirmRequired", {
        liveId: "live-1",
        actionId: "c1",
        summary: "Run rm -rf",
        reason: "Destructive",
        actionKind: "key",
      });
    });
    expect(container.textContent).toContain("Run rm -rf");
    expect(container.textContent).toContain("Allow");
    expect(container.textContent).toContain("Deny");

    const allowBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Allow",
    );
    await act(async () => {
      allowBtn?.click();
    });
    expect(container.textContent).not.toContain("Run rm -rf");
  });

  it("renders LiveOverlaySvg path primitives with hex color and fillOpacity", async () => {
    const mock = createMockLink();
    const ctrl = createLiveController();
    ctrl.attachLink(mock.link);
    await ctrl.start();

    await act(async () => {
      root.render(
        createElement(LiveOverlaySvg, {
          width: 1000,
          height: 500,
          mode: "copilot",
          subscribeOverlay: ctrl.subscribeOverlay,
          getInitialFrame: ctrl.getOverlayFrame,
        }),
      );
    });

    await act(async () => {
      mock.emit("live.overlay", {
        liveId: "live-1",
        epoch: 3,
        seq: 1,
        items: [
          {
            k: "path",
            id: "cat",
            pts: [[0.2, 0.2], [0.5, 0.2], [0.5, 0.6]],
            c: "warn",
            hex: "#FF9500",
            closed: true,
            fill: true,
            fillOpacity: 0.85,
            w: 4,
          } as unknown as { k: "path"; id: string; pts: [number, number][]; c: "warn"; closed: boolean; fill: boolean; w: number },
        ],
      });
    });

    const paths = container.querySelectorAll(".ls-live-overlay-svg path");
    const sketchPath = Array.from(paths).find((el) => el.getAttribute("stroke") === "#FF9500");
    expect(sketchPath).toBeTruthy();
    expect(sketchPath?.getAttribute("fill")).toBe("#FF9500");
    expect(sketchPath?.getAttribute("fill-opacity")).toBe("0.85");
  });

  it("clears api key input immediately on submit in LiveSettingsPopover", async () => {
    const mock = createMockLink();
    const ctrl = createLiveController();
    ctrl.attachLink(mock.link);
    await ctrl.loadCapabilities();

    await act(async () => {
      root.render(createElement(LiveSettingsPopover, { controller: ctrl, triggerLabel: "$0.00" }));
    });

    const trigger = container.querySelector(".ls-live-dock__cost") as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger.click();
    });

    const input = container.querySelector("#ls-live-api-key") as HTMLInputElement;
    expect(input).toBeTruthy();
    const form = input.closest("form")!;

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "sk-test-secret");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(input.value).toBe("");
    expect(mock.calls.some((c) => c.method === "live.secret.set")).toBe(true);
  });

  it("triggers emergencyStop on double Escape within 350ms", async () => {
    const mock = createMockLink();
    const ctrl = createLiveController();
    ctrl.attachLink(mock.link);
    await ctrl.start({ mode: "copilot" });

    await act(async () => {
      root.render(createElement(LiveHud, { controller: ctrl }));
    });

    const spy = vi.spyOn(ctrl, "emergencyStop");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("renders Dive Startup Opt-In card, scanning status, 4s completion toast, and mini conversation bubbles in LiveHud", async () => {
    setDesktopLocalePreference("zh");
    const mock = createMockLink();
    const ctrl = createLiveController();
    ctrl.attachLink(mock.link);

    await act(async () => {
      await ctrl.loadCapabilities();
      await ctrl.start();
      root.render(createElement(LiveHud, { controller: ctrl }));
    });

    // Startup opt-in card appears when needsPrompt is true
    expect(container.textContent).toContain("让 Dive 先了解一下你的工作台？");
    expect(container.textContent).toContain("含浏览器书签");

    const bookmarkCheckbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(bookmarkCheckbox.checked).toBe(false);
    await act(async () => {
      bookmarkCheckbox.click();
    });
    expect(bookmarkCheckbox.checked).toBe(true);

    const scanBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "后台了解我",
    );
    expect(scanBtn).toBeTruthy();
    await act(async () => {
      scanBtn?.click();
    });

    expect(mock.calls.find((c) => c.method === "live.memory.scan")?.params).toEqual({
      includeBookmarks: true,
      background: true,
    });
    expect(container.textContent).toContain("正在后台了解工作台…");

    await act(async () => {
      mock.emit("live.memory", {
        needsPrompt: false,
        prompted: true,
        optedIn: true,
        includeBookmarks: true,
        scanning: false,
        markdown: "# Dive Memory\n- LinkShell",
        counts: { projects: 4, apps: 8, urls: 2, bookmarks: 6, total: 20 },
        lastScanAt: 1_700_000_000_000,
      } satisfies LiveMemorySnapshot);
    });
    expect(container.textContent).toContain("已认识你的 4 个项目与 8 个常用软件");

    // Mini conversation bubble stack displays user, action, and assistant bubbles
    await act(async () => {
      mock.emit("live.transcript", {
        liveId: "live-1",
        id: "b1",
        role: "user",
        text: "打开 Chrome",
        final: true,
        ts: 1,
      });
      mock.emit("live.transcript", {
        liveId: "live-1",
        id: "b2",
        role: "action",
        text: "打开 Google Chrome",
        final: true,
        ts: 2,
      });
      mock.emit("live.transcript", {
        liveId: "live-1",
        id: "b3",
        role: "assistant",
        text: "已经帮你打开了",
        final: true,
        ts: 3,
      });
    });
    expect(container.textContent).toContain("你：打开 Chrome");
    expect(container.textContent).toContain("⚡ 打开 Google Chrome");
    expect(container.textContent).toContain("Dive：已经帮你打开了");
  });

  it("re-renders only the bubbles, not the dock, for each streamed transcript delta", async () => {
    const mock = createMockLink();
    const ctrl = createLiveController();
    ctrl.attachLink(mock.link);
    await act(async () => {
      await ctrl.loadCapabilities();
      await ctrl.start();
      root.render(createElement(LiveHud, { controller: ctrl }));
    });
    // Answer the memory opt-in first: while it is up the bubbles stay hidden.
    await act(async () => {
      mock.emit("live.memory", {
        needsPrompt: false,
        prompted: true,
        optedIn: false,
        includeBookmarks: false,
        scanning: false,
        markdown: "",
        counts: { projects: 0, apps: 0, urls: 0, bookmarks: 0, total: 0 },
      } satisfies LiveMemorySnapshot);
    });
    const settled = dockRenders.count;
    for (const [index, text] of ["Open", "Open Chr", "Open Chrome"].entries()) {
      await act(async () => {
        mock.emit("live.transcript", { liveId: "live-1", id: "u1", role: "user", text, final: false, ts: index });
      });
    }
    expect(container.querySelector(".ls-live-bubbles")?.textContent).toContain("Open Chrome");
    expect(dockRenders.count).toBe(settled);
  });

  it("renders Dive Memory section in LiveSettingsPopover with edit, rescan, and clear", async () => {
    setDesktopLocalePreference("zh");
    const mock = createMockLink();
    const ctrl = createLiveController();
    ctrl.attachLink(mock.link);
    await ctrl.loadCapabilities();

    await act(async () => {
      root.render(createElement(LiveSettingsPopover, { controller: ctrl, triggerLabel: "$0.00" }));
    });

    const trigger = container.querySelector(".ls-live-dock__cost") as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    expect(container.textContent).toContain("个人记忆 (Dive Memory)");
    const textarea = container.querySelector("#ls-live-memory-md") as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, "# Dive Memory\n- [pin] LinkShell");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const saveBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "保存记忆",
    );
    await act(async () => {
      saveBtn?.click();
    });
    expect(mock.calls.some((c) => c.method === "live.memory.set")).toBe(true);

    const rescanBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "重新扫描",
    );
    await act(async () => {
      rescanBtn?.click();
    });
    expect(mock.calls.some((c) => c.method === "live.memory.scan")).toBe(true);

    // Clear button stays disabled while scanning, then enables once scan finishes
    const clearBtnWhileScanning = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "清空记忆",
    ) as HTMLButtonElement | undefined;
    expect(clearBtnWhileScanning?.disabled).toBe(true);

    await act(async () => {
      mock.emit("live.memory", {
        needsPrompt: false,
        prompted: true,
        optedIn: true,
        includeBookmarks: false,
        scanning: false,
        markdown: "# Dive Memory\n- [pin] LinkShell",
        counts: { projects: 2, apps: 4, urls: 1, bookmarks: 0, total: 7 },
        lastScanAt: 1_700_000_000_000,
      } satisfies LiveMemorySnapshot);
    });

    const clearBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "清空记忆",
    ) as HTMLButtonElement | undefined;
    expect(clearBtn?.disabled).toBe(false);
    await act(async () => {
      clearBtn?.click();
    });
    expect(
      mock.calls.some(
        (c) => c.method === "live.memory.set" && (c.params as { clear?: boolean })?.clear === true,
      ),
    ).toBe(true);
  });

  it("sanitizes k:\"svg\" overlays strictly (blocks script, on*, foreignObject, javascript:, external URLs) and renders safe SVG", async () => {
    const hostile = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" onload="alert(1)">
      <defs>
        <linearGradient id="g1"><stop offset="0%" stop-color="#4c5fd5"/><stop offset="100%" stop-color="#4cc38a"/></linearGradient>
      </defs>
      <style>@import url(https://evil.example/leak.css); body { background: url(https://evil.example/b.png); }</style>
      <script>alert("xss")</script>
      <foreignObject width="100" height="100"><div xmlns="http://www.w3.org/1999/xhtml" onload="alert(2)">bad</div></foreignObject>
      <image href="https://evil.example/tracker.png" width="10" height="10"/>
      <a href="javascript:alert(3)"><circle cx="50" cy="50" r="20"/></a>
      <use href="https://evil.example/ext.svg#boom"/>
      <path d="M 10 10 L 90 90" stroke="url(#g1)" onclick="alert(4)" style="fill: url(https://evil.example/x.svg#y)"/>
      <circle id="c1" cx="500" cy="500" r="120" fill="url(#g1)" onmouseover="alert(5)"/>
    </svg>`;

    const sanitized = sanitizeSvgMarkup(hostile, "test-");
    expect(sanitized).toBeTruthy();
    expect(sanitized.toLowerCase()).not.toContain("<script");
    expect(sanitized.toLowerCase()).not.toContain("foreignobject");
    expect(sanitized.toLowerCase()).not.toContain("onload");
    expect(sanitized.toLowerCase()).not.toContain("onclick");
    expect(sanitized.toLowerCase()).not.toContain("onmouseover");
    expect(sanitized.toLowerCase()).not.toContain("javascript:");
    expect(sanitized.toLowerCase()).not.toContain("https://evil.example");
    expect(sanitized.toLowerCase()).not.toContain("<image");
    expect(sanitized.toLowerCase()).not.toContain("@import");
    expect(sanitized).toContain('id="test-g1"');
    expect(sanitized).toContain('fill="url(#test-g1)"');

    const mock = createMockLink();
    const ctrl = createLiveController();
    ctrl.attachLink(mock.link);
    await ctrl.start();

    await act(async () => {
      root.render(
        createElement(LiveOverlaySvg, {
          width: 1000,
          height: 500,
          mode: "copilot",
          subscribeOverlay: ctrl.subscribeOverlay,
          getInitialFrame: ctrl.getOverlayFrame,
        }),
      );
    });

    await act(async () => {
      mock.emit("live.overlay", {
        liveId: "live-1",
        epoch: 3,
        seq: 2,
        items: [
          {
            k: "svg",
            id: "cat-1",
            svg: hostile,
            x: 0.1,
            y: 0.2,
            w: 0.5,
            h: 0.6,
            ttl: 10_000,
          },
        ],
      });
    });

    const group = container.querySelector('[data-live-svg-id="cat-1"]');
    expect(group).toBeTruthy();
    const nestedSvg = group?.querySelector("svg");
    expect(nestedSvg).toBeTruthy();
    expect(nestedSvg?.getAttribute("x")).toBe("100.0");
    expect(nestedSvg?.getAttribute("y")).toBe("100.0");
    expect(nestedSvg?.getAttribute("width")).toBe("500.0");
    expect(nestedSvg?.getAttribute("height")).toBe("300.0");
    expect(group?.querySelector("script")).toBeNull();
    expect(group?.querySelector("foreignObject")).toBeNull();
    expect(group?.querySelector("circle")?.getAttribute("fill")).toBe("url(#ls-cat-1-g1)");

    // Appending a second SVG layer with `append: true` preserves the first SVG layer
    await act(async () => {
      mock.emit("live.overlay", {
        liveId: "live-1",
        epoch: 3,
        seq: 3,
        items: [
          {
            k: "svg",
            id: "cat-2",
            svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M10 10 L90 90" stroke="#4c5fd5" stroke-width="4" fill="none"/></svg>',
            append: true,
          },
        ],
      });
    });
    expect(container.querySelector('[data-live-svg-id="cat-1"]')).toBeTruthy();
    expect(container.querySelector('[data-live-svg-id="cat-2"]')).toBeTruthy();

    // Transient cursor + ripple frame must preserve active SVG (and path) artwork
    await act(async () => {
      mock.emit("live.overlay", {
        liveId: "live-1",
        epoch: 3,
        seq: 4,
        items: [
          {
            k: "path",
            id: "sketch-1",
            pts: [[0.1, 0.1], [0.4, 0.4]],
            hex: "#4CC38A",
            w: 3,
          },
        ],
      });
    });
    expect(container.querySelector('[data-live-svg-id="cat-1"]')).toBeTruthy();
    expect(container.querySelector('[data-live-svg-id="cat-2"]')).toBeTruthy();
    expect(container.querySelector('.ls-live-overlay-svg path[stroke="#4CC38A"]')).toBeTruthy();

    await act(async () => {
      mock.emit("live.overlay", {
        liveId: "live-1",
        epoch: 3,
        seq: 5,
        items: [
          { k: "cursor", x: 0.5, y: 0.5, s: "click" },
          { k: "ripple", id: "r1", x: 0.5, y: 0.5, c: "accent" },
        ],
      });
    });
    expect(container.querySelector('[data-live-svg-id="cat-1"]')).toBeTruthy();
    expect(container.querySelector('[data-live-svg-id="cat-2"]')).toBeTruthy();
    expect(container.querySelector('.ls-live-overlay-svg path[stroke="#4CC38A"]')).toBeTruthy();

    // Non-append SVG replaces prior SVG layers cleanly
    await act(async () => {
      mock.emit("live.overlay", {
        liveId: "live-1",
        epoch: 3,
        seq: 6,
        items: [
          {
            k: "svg",
            id: "cat-3",
            svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="20" fill="#4c5fd5"/></svg>',
          },
        ],
      });
    });
    expect(container.querySelector('[data-live-svg-id="cat-1"]')).toBeNull();
    expect(container.querySelector('[data-live-svg-id="cat-2"]')).toBeNull();
    expect(container.querySelector('[data-live-svg-id="cat-3"]')).toBeTruthy();

    // Empty overlay frame clears all SVG and path layers
    await act(async () => {
      mock.emit("live.overlay", {
        liveId: "live-1",
        epoch: 3,
        seq: 7,
        items: [],
      });
    });
    expect(container.querySelector('[data-live-svg-id="cat-3"]')).toBeNull();
    expect(container.querySelector('.ls-live-overlay-svg path[stroke="#4CC38A"]')).toBeNull();
  });
});
