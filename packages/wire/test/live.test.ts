import { describe, expect, it } from "vitest";
import {
  HOST_PROTOCOL,
  LIVE_AUDIO_CH_AI,
  LIVE_AUDIO_CH_DESKTOP,
  LIVE_AUDIO_CH_MIC,
  LIVE_AUDIO_CH_VIRTUAL_MIC,
  LIVE_BARGE_IN_EMERGENCY_STOP,
  LIVE_BARGE_IN_INPUT_KIND,
  LIVE_BARGE_IN_KEYBOARD,
  LIVE_BARGE_IN_SPEECH_END,
  LIVE_BARGE_IN_TOUCH_OR_MOUSE,
  hostFeatureCapabilitiesSchema,
  isMethodName,
  liveActionSchema,
  liveAxSnapshotSchema,
  liveFenceSchema,
  liveMethods,
  liveModeSchema,
  liveNotifications,
  liveOverlayItemSchema,
  liveProfileConfigSchema,
  liveProfileViewSchema,
  liveProviderSchema,
  liveStateSchema,
  machineInfoSchema,
  methods,
  notifications,
  type LiveAction,
  type LiveAxSnapshot,
  type LiveFence,
  type LiveMode,
  type LiveOverlayItem,
  type LiveProfileConfig,
  type LiveProfileView,
  type LiveProvider,
  type LiveState,
  type MethodParams,
  type MethodResult,
  type NotificationParams,
} from "../src/index.js";

describe("LinkShell Live wire protocol (additive on HOST_PROTOCOL = 5)", () => {
  it("preserves HOST_PROTOCOL = 5 and adds optional capabilities.live cleanly", () => {
    expect(HOST_PROTOCOL).toBe(5);

    // Older hosts omit capabilities.live cleanly.
    const legacy = machineInfoSchema.parse({
      machineId: "m-legacy",
      hostname: "OldMac",
      platform: "darwin",
      hostVersion: "0.10.140",
      protocol: 5,
      capabilities: { sideChat: true },
      agents: [],
    });
    expect(legacy.capabilities?.live).toBeUndefined();

    // Live-capable hosts advertise capabilities.live = true.
    const cap = hostFeatureCapabilitiesSchema.parse({ sideChat: true, live: true });
    expect(cap.live).toBe(true);

    // Shared transport channel & barge-in constants match live-contracts.md §1.
    expect([LIVE_AUDIO_CH_DESKTOP, LIVE_AUDIO_CH_VIRTUAL_MIC, LIVE_AUDIO_CH_AI, LIVE_AUDIO_CH_MIC]).toEqual([0, 1, 2, 3]);
    expect(LIVE_BARGE_IN_INPUT_KIND).toBe(10);
    expect([
      LIVE_BARGE_IN_TOUCH_OR_MOUSE,
      LIVE_BARGE_IN_KEYBOARD,
      LIVE_BARGE_IN_EMERGENCY_STOP,
      LIVE_BARGE_IN_SPEECH_END,
    ]).toEqual([0, 1, 2, 3]);
  });

  it("validates core enums, extensible LiveProvider, and LiveFence variants", () => {
    const modes: LiveMode[] = ["tutor", "copilot"];
    for (const m of modes) expect(liveModeSchema.parse(m)).toBe(m);
    expect(liveModeSchema.safeParse("autonomous").success).toBe(false);

    const states: LiveState[] = [
      "idle",
      "connecting",
      "tutor",
      "active",
      "awaiting_confirm",
      "paused_privacy",
      "human_override",
      "emergency_stop",
      "error",
    ];
    expect(liveStateSchema.options).toEqual(states);

    const knownProviders: LiveProvider[] = ["gemini-live", "qwen-omni", "openai-realtime"];
    for (const p of knownProviders) expect(liveProviderSchema.parse(p)).toBe(p);
    expect(liveProviderSchema.safeParse("").success).toBe(false);

    const fences: LiveFence[] = [
      { kind: "full" },
      { kind: "display", displayId: "display-1" },
      { kind: "apps", bundleIds: ["com.apple.dt.Xcode", "com.microsoft.VSCode"] },
    ];
    for (const f of fences) expect(liveFenceSchema.parse(f)).toEqual(f);
    expect(liveFenceSchema.safeParse({ kind: "apps", bundleIds: [] }).success).toBe(false);
    expect(liveFenceSchema.safeParse({ kind: "display", displayId: "" }).success).toBe(false);
  });

  it("validates LiveOverlayItem primitives matching live-contracts.md §1.3 verbatim", () => {
    const items: LiveOverlayItem[] = [
      { k: "cursor", x: 0.42, y: 0.31, s: "move", label: "Run" },
      { k: "box", id: "b1", r: [0.1, 0.06, 0.05, 0.03], c: "accent", label: "Click Run", ttl: 3500 },
      { k: "arrow", id: "a1", from: [0.2, 0.2], to: [0.12, 0.07], c: "accent", ttl: 3500 },
      { k: "ripple", id: "r1", x: 0.12, y: 0.07, c: "ok", ttl: 600 },
      {
        k: "path",
        id: "p1",
        pts: [[0.3, 0.3], [0.5, 0.3], [0.4, 0.5]],
        c: "warn",
        hex: "#f97316",
        closed: true,
        fill: true,
        fillOpacity: 0.85,
        w: 3,
        label: "Garfield",
        ttl: 15000,
      },
      // Legacy path item omitting hex & fillOpacity stays 100% valid.
      { k: "path", id: "p2", pts: [[0.1, 0.1], [0.2, 0.2]], c: "accent" },
      // Rich SVG overlay item (full-screen default or positioned rect).
      {
        k: "svg",
        id: "svg1",
        svg: '<svg viewBox="0 0 1000 1000"><circle cx="500" cy="500" r="200" fill="#f97316"/></svg>',
        x: 0.1,
        y: 0.1,
        w: 0.8,
        h: 0.8,
        ttl: 20_000,
      },
      { k: "svg", id: "svg2", svg: '<svg viewBox="0 0 1000 1000"></svg>', append: true },
    ];
    for (const item of items) {
      expect(liveOverlayItemSchema.parse(item)).toEqual(item);
    }

    // Coordinates, hex colors, svg payload, and fillOpacity strictly validated.
    expect(liveOverlayItemSchema.safeParse({ k: "cursor", x: 1.2, y: 0.5 }).success).toBe(false);
    expect(liveOverlayItemSchema.safeParse({ k: "ripple", id: "r2", x: -0.1, y: 0.5 }).success).toBe(false);
    expect(liveOverlayItemSchema.safeParse({ k: "box", id: "b2", r: [0, 0, 1.5, 0.2] }).success).toBe(false);
    expect(liveOverlayItemSchema.safeParse({ k: "path", id: "p3", pts: [[0.1, 0.1], [0.2, 0.2]], hex: "orange" }).success).toBe(false);
    expect(liveOverlayItemSchema.safeParse({ k: "path", id: "p4", pts: [[0.1, 0.1], [0.2, 0.2]], fillOpacity: 1.5 }).success).toBe(false);
    expect(liveOverlayItemSchema.safeParse({ k: "svg", id: "s1", svg: "" }).success).toBe(false);
    expect(liveOverlayItemSchema.safeParse({ k: "svg", id: "s2", svg: "<svg/>", x: 1.5 }).success).toBe(false);
    expect(liveOverlayItemSchema.safeParse({ k: "svg", id: "s3", svg: "x".repeat(65_537) }).success).toBe(false);
  });

  it("validates LiveAxSnapshot and LiveAxElement matching live-contracts.md §2.4", () => {
    const snap: LiveAxSnapshot = {
      seq: 42,
      tsMs: 1_760_000_000_000,
      display: { id: "69733382", w: 1512, h: 982, scale: 2 },
      frontApp: { bundle: "com.apple.dt.Xcode", title: "LinkShell", pid: 4123 },
      windowRect: [0.05, 0.04, 0.9, 0.91],
      sparse: false,
      hash: "a1b2c3d4e5f60708",
      elements: [
        { id: "e1", r: "btn", t: "Run", b: [0.11, 0.06, 0.03, 0.03], ax: ["press"], f: true },
        { id: "e2", r: "input", t: "Filter", v: "ScreenCapturer", b: [0.07, 0.92, 0.18, 0.03], ax: ["setValue", "press"] },
        { id: "e3", r: "btn", t: "Stop", b: [0.15, 0.06, 0.03, 0.03], dis: true },
      ],
    };
    expect(liveAxSnapshotSchema.parse(snap)).toEqual(snap);
  });

  it("validates all 10 LiveAction kinds matching live-contracts.md §2.2", () => {
    const actions: LiveAction[] = [
      { kind: "ax_press", axId: "e12", axSeq: 42 },
      { kind: "ax_set_value", axId: "e2", axSeq: 42, value: "hello" },
      { kind: "ax_show_menu", axId: "e5", axSeq: 42 },
      { kind: "click", x: 0.5, y: 0.4, button: "left", clicks: 2 },
      { kind: "move", x: 0.5, y: 0.4 },
      { kind: "drag", from: [0.1, 0.2], to: [0.7, 0.8] },
      { kind: "scroll", x: 0.5, y: 0.4, dx: 0, dy: -3 },
      { kind: "type", text: "hello" },
      { kind: "key", key: "Return", mods: ["meta", "shift"] },
      { kind: "wait", ms: 120 },
    ];
    for (const action of actions) {
      expect(liveActionSchema.parse(action)).toEqual(action);
    }
    // Wait strictly capped at <= 1500ms.
    expect(liveActionSchema.safeParse({ kind: "wait", ms: 1501 }).success).toBe(false);
    expect(liveActionSchema.safeParse({ kind: "click", x: 0.5, y: 0.5, clicks: 3 }).success).toBe(false);
  });

  it("validates non-secret LiveProfileConfig & LiveProfileView and strips stray secrets", () => {
    const cfg: LiveProfileConfig = {
      id: "qwen-default",
      label: "Qwen Omni Realtime",
      provider: "qwen-omni",
      model: "qwen3.8-omni-flash-realtime",
      baseUrl: "wss://ws123.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime",
      workspaceId: "ws123",
      region: "cn-beijing",
      voice: "Tina",
      apiKeyEnv: "DASHSCOPE_API_KEY",
      grounderModel: "qwen3-vl-flash",
      budgetUsd: 2.0,
    };
    const parsedCfg = liveProfileConfigSchema.parse({ ...cfg, apiKey: "sk-must-be-stripped" });
    expect(parsedCfg).toEqual(cfg);
    expect("apiKey" in parsedCfg).toBe(false);

    const view: LiveProfileView = {
      ...cfg,
      configured: true,
      keySource: "keychain",
      hint: "...9f2a",
      supportsVoice: true,
    };
    const parsedView = liveProfileViewSchema.parse({ ...view, apiKey: "sk-never-echoed" });
    expect(parsedView).toEqual(view);
    expect("apiKey" in parsedView).toBe(false);
  });

  it("registers and validates all 15 live.* RPC methods", () => {
    const expectedMethods = [
      "live.capabilities",
      "live.profiles.get",
      "live.profiles.set",
      "live.secret.set",
      "live.start",
      "live.stop",
      "live.mode",
      "live.steer",
      "live.bargeIn",
      "live.speechEnd",
      "live.confirm",
      "live.audio",
      "live.memory.get",
      "live.memory.scan",
      "live.memory.set",
    ] as const;
    expect(Object.keys(liveMethods)).toEqual(expectedMethods);
    for (const name of expectedMethods) {
      expect(isMethodName(name)).toBe(true);
    }

    const profileView: LiveProfileView = {
      id: "gemini-default",
      label: "Gemini Live",
      provider: "gemini-live",
      model: "gemini-live-2.5-flash-native-audio",
      configured: true,
      keySource: "env",
      hint: "...4c10",
    };

    const capsRes: MethodResult<"live.capabilities"> = methods["live.capabilities"].result.parse({
      supported: true,
      axTrusted: true,
      recording: true,
      activeLiveId: "live-1",
      activeState: "active",
      activeMode: "copilot",
      profiles: [profileView],
      defaultProfileId: "gemini-default",
    });
    expect(capsRes.activeState).toBe("active");

    expect(methods["live.profiles.get"].params.parse({})).toEqual({});
    expect(
      methods["live.profiles.get"].result.parse({ profiles: [profileView], defaultProfileId: "gemini-default" }),
    ).toEqual({ profiles: [profileView], defaultProfileId: "gemini-default" });

    const setProfilesParams: MethodParams<"live.profiles.set"> = {
      profiles: [
        {
          id: "gemini-default",
          label: "Gemini Live",
          provider: "gemini-live",
          model: "gemini-live-2.5-flash-native-audio",
        },
      ],
      defaultProfileId: "gemini-default",
    };
    expect(methods["live.profiles.set"].params.parse(setProfilesParams)).toEqual(setProfilesParams);
    expect(methods["live.profiles.set"].result.parse({ ok: true })).toEqual({ ok: true });

    expect(methods["live.secret.set"].params.parse({ profileId: "gemini-default", apiKey: "secret-123" })).toEqual({
      profileId: "gemini-default",
      apiKey: "secret-123",
    });
    expect(methods["live.secret.set"].params.parse({ profileId: "gemini-default", apiKey: "" })).toEqual({
      profileId: "gemini-default",
      apiKey: "",
    });
    expect(methods["live.secret.set"].result.parse({ ok: true, configured: true, hint: "...-123" })).toEqual({
      ok: true,
      configured: true,
      hint: "...-123",
    });

    const startParams: MethodParams<"live.start"> = {
      display: "69733382",
      mode: "copilot",
      fence: { kind: "display", displayId: "69733382" },
      profileId: "gemini-default",
      voiceEnabled: true,
      voiceMode: "handsfree",
      budgetUsd: 1.5,
      nativeAudioChannel: true,
    };
    expect(methods["live.start"].params.parse(startParams)).toEqual(startParams);
    const startRes: MethodResult<"live.start"> = methods["live.start"].result.parse({
      liveId: "live-1",
      displayId: "69733382",
      state: "connecting",
      mode: "copilot",
      epoch: 0,
      provider: "gemini-live",
      model: "gemini-live-2.5-flash-native-audio",
    });
    expect(startRes.provider).toBe("gemini-live");

    expect(methods["live.stop"].params.parse({ liveId: "live-1" })).toEqual({ liveId: "live-1" });
    expect(methods["live.stop"].result.parse({ ok: true })).toEqual({ ok: true });

    expect(methods["live.mode"].params.parse({ liveId: "live-1", mode: "tutor" })).toEqual({
      liveId: "live-1",
      mode: "tutor",
    });
    expect(methods["live.mode"].result.parse({ ok: true, mode: "tutor", state: "tutor" })).toEqual({
      ok: true,
      mode: "tutor",
      state: "tutor",
    });

    expect(methods["live.steer"].params.parse({ liveId: "live-1", text: "Click Run" })).toEqual({
      liveId: "live-1",
      text: "Click Run",
    });
    expect(methods["live.steer"].result.parse({ ok: true })).toEqual({ ok: true });

    expect(methods["live.bargeIn"].params.parse({ liveId: "live-1", reason: "stop" })).toEqual({
      liveId: "live-1",
      reason: "stop",
    });
    expect(methods["live.bargeIn"].result.parse({ ok: true, epoch: 4 })).toEqual({ ok: true, epoch: 4 });

    expect(methods["live.speechEnd"].params.parse({ liveId: "live-1" })).toEqual({ liveId: "live-1" });
    expect(methods["live.speechEnd"].result.parse({ ok: true })).toEqual({ ok: true });

    expect(
      methods["live.confirm"].params.parse({
        liveId: "live-1",
        actionId: "act-1",
        allow: true,
        rememberForSession: false,
      }),
    ).toEqual({
      liveId: "live-1",
      actionId: "act-1",
      allow: true,
      rememberForSession: false,
    });
    expect(methods["live.confirm"].result.parse({ ok: true })).toEqual({ ok: true });

    expect(
      methods["live.audio"].params.parse({
        liveId: "live-1",
        pcm16Base64: "AAAA",
        sampleRate: 16_000,
        speechEnd: true,
      }),
    ).toEqual({
      liveId: "live-1",
      pcm16Base64: "AAAA",
      sampleRate: 16_000,
      speechEnd: true,
    });
    expect(methods["live.audio"].result.parse({ ok: true })).toEqual({ ok: true });

    const memorySnapshot = {
      needsPrompt: false,
      prompted: true,
      optedIn: true,
      includeBookmarks: false,
      scanning: false,
      markdown: "# Dive Memory\n- LinkShell: ~/claude-remote\n",
      counts: { projects: 3, apps: 5, urls: 2, bookmarks: 0, total: 10 },
      lastScanAt: 1_760_000_000_000,
      lastUpdatedAt: 1_760_000_001_000,
    };
    expect(methods["live.memory.get"].params.parse({})).toEqual({});
    expect(methods["live.memory.get"].result.parse(memorySnapshot)).toEqual(memorySnapshot);
    expect(methods["live.memory.scan"].params.parse({ includeBookmarks: true, background: true })).toEqual({
      includeBookmarks: true,
      background: true,
    });
    expect(methods["live.memory.scan"].result.parse({ ...memorySnapshot, scanning: true })).toEqual({
      ...memorySnapshot,
      scanning: true,
    });
    expect(methods["live.memory.set"].params.parse({ dismissed: true })).toEqual({ dismissed: true });
    expect(methods["live.memory.set"].params.parse({ markdown: "# Pin\n- [pin] test", clear: false })).toEqual({
      markdown: "# Pin\n- [pin] test",
      clear: false,
    });
    expect(methods["live.memory.set"].result.parse(memorySnapshot)).toEqual(memorySnapshot);
  });

  it("registers and validates all 8 live.* notifications", () => {
    const expectedNotifications = [
      "live.state",
      "live.overlay",
      "live.transcript",
      "live.confirmRequired",
      "live.usage",
      "live.audioOut",
      "live.audioFlush",
      "live.memory",
    ] as const;
    expect(Object.keys(liveNotifications)).toEqual(expectedNotifications);
    for (const name of expectedNotifications) {
      expect(Object.prototype.hasOwnProperty.call(notifications, name)).toBe(true);
    }

    const st: NotificationParams<"live.state"> = notifications["live.state"].parse({
      liveId: "live-1",
      state: "paused_privacy",
      mode: "copilot",
      epoch: 3,
      displayId: "69733382",
      privacyReason: "secure_input",
      provider: "qwen-omni",
      model: "qwen3.8-omni-flash-realtime",
    });
    expect(st.privacyReason).toBe("secure_input");

    const ov: NotificationParams<"live.overlay"> = notifications["live.overlay"].parse({
      liveId: "live-1",
      epoch: 3,
      seq: 42,
      items: [{ k: "cursor", x: 0.42, y: 0.31, s: "click", label: "Run" }],
    });
    expect(ov.items).toHaveLength(1);

    const tr: NotificationParams<"live.transcript"> = notifications["live.transcript"].parse({
      liveId: "live-1",
      id: "msg-1",
      role: "assistant",
      text: "Clicking Run now",
      final: true,
      ts: 1_760_000_000_000,
    });
    expect(tr.role).toBe("assistant");

    const cf: NotificationParams<"live.confirmRequired"> = notifications["live.confirmRequired"].parse({
      liveId: "live-1",
      actionId: "act-9",
      summary: "Delete staging database",
      reason: "Destructive command requires confirmation",
      targetRect: [0.3, 0.4, 0.2, 0.1],
      actionKind: "click",
    });
    expect(cf.actionId).toBe("act-9");

    const us: NotificationParams<"live.usage"> = notifications["live.usage"].parse({
      liveId: "live-1",
      inputTokens: 12_000,
      outputTokens: 1_400,
      framesSent: 18,
      estimatedUsd: 0.042,
      budgetUsd: 1.5,
      elapsedSec: 94.5,
    });
    expect(us.framesSent).toBe(18);

    const ao: NotificationParams<"live.audioOut"> = notifications["live.audioOut"].parse({
      liveId: "live-1",
      audioEpoch: 7,
      pcm16Base64: "AAAA",
      sampleRate: 24_000,
    });
    expect(ao.sampleRate).toBe(24_000);

    const af: NotificationParams<"live.audioFlush"> = notifications["live.audioFlush"].parse({
      liveId: "live-1",
      audioEpoch: 8,
    });
    expect(af.audioEpoch).toBe(8);

    const mem: NotificationParams<"live.memory"> = notifications["live.memory"].parse({
      needsPrompt: true,
      prompted: false,
      optedIn: false,
      includeBookmarks: false,
      scanning: false,
      markdown: "",
      counts: { projects: 0, apps: 0, urls: 0, bookmarks: 0, total: 0 },
    });
    expect(mem.needsPrompt).toBe(true);
  });
});
