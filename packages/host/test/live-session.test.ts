import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  LiveAudioOutNotification,
  LiveAxSnapshot,
  LiveMemoryNotification,
  LiveOverlayNotification,
  LiveStateNotification,
  LiveTranscriptNotification,
} from "@linkshell/wire";
import type { BrainCallbacks, BrainStartOptions, BrainToolResponse, RealtimeBrainAdapter } from "../src/live/adapters/types.js";
import type { GeminiTranscribeCallbacks, GeminiTranscribeOptions } from "../src/live/adapters/gemini-transcribe.js";
import {
  encodeAudioMeta,
  encodeLivePipeFrame,
  LIVE_FRAME_AX_SNAPSHOT,
  LIVE_FRAME_MIC_UPLINK,
  LIVE_FRAME_VIDEO,
  MIC_FLAG_SPEECH_END,
  MIC_FLAG_VOICE_ACTIVE,
  VIDEO_FLAG_IS_ROI,
  VIDEO_FLAG_IS_SETTLE_REFINE,
} from "../src/live/binary-pipe.js";
import {
  LiveSessionManager,
  sanitizeLiveTraceText,
  type LiveHelperBridge,
  type LiveShadowEar,
  type LiveTurnTraceRecord,
} from "../src/live/session.js";
import { LiveSettingsStore } from "../src/live/settings.js";

class FakeAdapter implements RealtimeBrainAdapter {
  readonly provider = "gemini-live" as const;
  readonly model = "models/gemini-4-live";
  readonly inputSampleRate = 16000;
  readonly outputSampleRate = 24000;
  readonly supportsNonBlockingTools = true;
  startOptions?: BrainStartOptions;
  callbacks?: BrainCallbacks;
  toolResponseBatches: BrainToolResponse[][] = [];
  videoFrames: Array<{ bytes: number; isRoi: boolean }> = [];
  audioStreamEnds = 0;
  cancelled = 0;

  get toolResponses(): BrainToolResponse[] {
    return this.toolResponseBatches.flat();
  }

  async connect(options: BrainStartOptions, callbacks: BrainCallbacks): Promise<void> {
    this.startOptions = options;
    this.callbacks = callbacks;
    callbacks.onReady();
  }
  sendAudio(): void {}
  sendAudioStreamEnd(): void {
    this.audioStreamEnds += 1;
  }
  sendVideoFrame(jpeg: Buffer, isRoi = false): void {
    this.videoFrames.push({ bytes: jpeg.length, isRoi });
  }
  sendAxContext(): void {}
  sendSteerText(): void {}
  sendToolResponses(responses: BrainToolResponse[]): void {
    this.toolResponseBatches.push(responses);
  }
  cancelResponse(): void {
    this.cancelled += 1;
  }
  close(): void {}
}

class FakeShadowEar implements LiveShadowEar {
  ready = false;
  closed = false;
  connectCalls = 0;
  connectError?: Error;
  callbacks?: GeminiTranscribeCallbacks;
  sentAudio: Array<{ bytes: number; sampleRate: number; isZero: boolean }> = [];
  audioStreamEnds = 0;

  get isReady(): boolean {
    return this.ready && !this.closed;
  }

  async connect(_options: GeminiTranscribeOptions, callbacks: GeminiTranscribeCallbacks): Promise<void> {
    this.connectCalls += 1;
    this.callbacks = callbacks;
    if (this.connectError) throw this.connectError;
    this.ready = true;
    callbacks.onReady();
  }

  sendAudio(pcm16: Buffer, sampleRate = 16_000): void {
    const isZero = pcm16.every((b) => b === 0);
    this.sentAudio.push({ bytes: pcm16.length, sampleRate, isZero });
  }

  sendAudioStreamEnd(): void {
    this.audioStreamEnds += 1;
  }

  close(): void {
    this.closed = true;
    this.ready = false;
  }
}

class FakeHelper implements LiveHelperBridge {
  sent: Array<{ id: string; msg: Record<string, unknown> }> = [];
  onEvent?: (msg: Record<string, unknown>) => void;
  pipeSocketPath?: string;
  execHandler?: (msg: Record<string, unknown>, helper: FakeHelper) => void;

  supported() { return true; }
  async access() { return { recording: true, trusted: true }; }
  async openLive(_id: string, params: Record<string, unknown>, onEvent: (msg: Record<string, unknown>) => void) {
    this.onEvent = onEvent;
    this.pipeSocketPath = typeof params.socket === "string" ? params.socket : undefined;
  }
  sendLive(id: string, msg: Record<string, unknown>) {
    this.sent.push({ id, msg });
    if (msg.t === "live.exec") {
      if (this.execHandler) {
        this.execHandler(msg, this);
      } else {
        this.onEvent?.({ t: "live.exec.result", reqId: msg.reqId, ok: true, epoch: msg.epoch, completed: 1 });
      }
    } else if (msg.t === "live.workspace") {
      this.onEvent?.({
        t: "live.workspace.result",
        reqId: msg.reqId,
        ok: true,
        frontApp: { app: "Cursor", bundle: "com.todesktop.cursor", title: "LinkShell", pid: 222 },
        windows: [
          { app: "Cursor", bundle: "com.todesktop.cursor", title: "LinkShell", displayId: "4", minimized: false },
          { app: "Google Chrome", bundle: "com.google.Chrome", title: "Docs", displayId: "1", minimized: false },
        ],
      });
    } else if (msg.t === "live.window") {
      this.onEvent?.({
        t: "live.window.result",
        reqId: msg.reqId,
        ok: true,
        app: typeof msg.app === "string" ? msg.app : "Cursor",
        onActiveDisplay: true,
        movedToDisplay: "4",
        frontApp: typeof msg.app === "string" ? msg.app : "Cursor",
      });
    }
  }
  closeLive() {}
}

function makeAxSnapshot(seq = 1): LiveAxSnapshot {
  return {
    seq,
    tsMs: Date.now(),
    display: { id: "4", w: 2560, h: 1440, scale: 1 },
    frontApp: { bundle: "com.apple.Safari", title: "Docs", pid: 100 },
    sparse: false,
    hash: `h${seq}`,
    elements: [
      { id: "e1", r: "btn", t: "Run", b: [0.2, 0.1, 0.1, 0.05], ax: ["press"] },
      { id: "e2", r: "input", t: "Search", b: [0.3, 0.2, 0.2, 0.04], ax: ["setValue"] },
    ],
  };
}

describe("LiveSessionManager", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function createHarness(opts: {
    overrideRecoverMs?: number;
    roiWaitMs?: number;
    postActionFrameWaitMs?: number;
    openRunner?: (args: string[]) => Promise<void>;
    hub?: import("../src/hub.js").SessionHub;
    createAdapter?: () => RealtimeBrainAdapter;
    createShadowEar?: () => LiveShadowEar;
    grounder?: import("../src/live/session.js").LiveSessionManagerOptions["grounder"];
    operator?: import("../src/live/session.js").LiveSessionManagerOptions["operator"];
  } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "ls-live-test-"));
    dirs.push(dir);
    const helper = new FakeHelper();
    const adapter = new FakeAdapter();
    const logs: string[] = [];
    const events = {
      states: [] as LiveStateNotification[],
      overlays: [] as LiveOverlayNotification[],
      transcripts: [] as LiveTranscriptNotification[],
      flushes: [] as number[],
      audioOuts: [] as LiveAudioOutNotification[],
      confirms: [] as string[],
      memories: [] as LiveMemoryNotification[],
    };
    const settings = new LiveSettingsStore({
      home: dir,
      env: () => ({ GEMINI_API_KEY: "fake-test-key-1234" }),
      secrets: { read: async () => undefined, write: async () => {}, remove: async () => {} },
    });
    const manager = new LiveSessionManager({
      home: dir,
      settings,
      helper,
      hub: opts.hub,
      openRunner: opts.openRunner ?? (async () => {}),
      createAdapter: opts.createAdapter ?? (() => adapter),
      ...(opts.createShadowEar ? { createShadowEar: opts.createShadowEar } : {}),
      ...(opts.grounder ? { grounder: opts.grounder } : {}),
      ...(opts.operator ? { operator: opts.operator } : {}),
      overrideRecoverMs: opts.overrideRecoverMs ?? 45,
      roiWaitMs: opts.roiWaitMs ?? 40,
      postActionFrameWaitMs: opts.postActionFrameWaitMs ?? 80,
      startupWorkspaceWaitMs: 60,
      log: (m) => logs.push(m),
      notifier: {
        state: (n) => events.states.push(n),
        overlay: (n) => events.overlays.push(n),
        transcript: (n) => events.transcripts.push(n),
        confirmRequired: (n) => events.confirms.push(n.actionId),
        usage: () => {},
        audioOut: (n) => events.audioOuts.push(n),
        audioFlush: (n) => events.flushes.push(n.audioEpoch),
        memory: (n) => events.memories.push(n),
      },
    });
    return { dir, logs, manager, helper, adapter, events };
  }

  async function sendFrame(helper: FakeHelper, adapter: FakeAdapter): Promise<void> {
    const client = createConnection(helper.pipeSocketPath!);
    await new Promise<void>((r) => client.once("connect", () => r()));
    client.write(encodeLivePipeFrame(LIVE_FRAME_VIDEO, 0, Buffer.alloc(0), Buffer.from("screen")));
    for (let i = 0; i < 50 && adapter.videoFrames.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    client.end();
  }

  const execsOf = (helper: FakeHelper) => helper.sent.filter((m) => m.msg.t === "live.exec").map((m) => m.msg.actions);

  it("clicks where the grounder finds the described control on the current frame", async () => {
    const seen: string[] = [];
    const { manager, helper, adapter } = createHarness({
      grounder: {
        locate: async (req) => {
          seen.push(`${req.jpeg.toString()}|${req.target}`);
          return { kind: "point", point: [0.4, 0.6], model: "m", ms: 1 };
        },
      },
    });
    const started = await manager.start({});
    await sendFrame(helper, adapter);
    adapter.callbacks?.onToolCalls([{ id: "g1", name: "click", args: { target: "排队消息的垃圾桶", x: 100, y: 100 } }]);
    for (let i = 0; i < 100 && adapter.toolResponses.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual(["screen|排队消息的垃圾桶"]);
    expect(execsOf(helper).at(-1)).toMatchObject([{ kind: "click", x: 0.4, y: 0.6 }]);
    expect(adapter.toolResponses[0]?.result).toMatchObject({ ok: true, grounded: true });
    await manager.stop(started.liveId);
  });

  it("runs an operate job's actions through the helper and stops it on barge-in", async () => {
    let bargeIn = () => {};
    const after: boolean[] = [];
    const { manager, helper, adapter } = createHarness({
      operator: async (goal, deps) => {
        const picture = await deps.screen();
        const first = await deps.execute("click", { target: "归档", x: 250, y: 500 });
        after.push(deps.aborted());
        bargeIn();
        after.push(deps.aborted());
        return { ok: first.ok === true, summary: `${goal}:${picture?.toString()}`, steps: 1 };
      },
    });
    const started = await manager.start({});
    bargeIn = () => void manager.bargeIn(started.liveId, "manual");
    await sendFrame(helper, adapter);
    adapter.callbacks?.onToolCalls([{ id: "o1", name: "operate", args: { goal: "归档邮件" } }]);
    for (let i = 0; i < 100 && after.length < 2; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(after).toEqual([false, true]);
    expect(execsOf(helper).at(-1)).toMatchObject([{ kind: "click", x: 0.25, y: 0.5 }]);
    await manager.stop(started.liveId);
  });

  it("defaults to unified copilot mode while keeping explicit tutor mode read-only with overlay annotations", async () => {
    const { manager, helper, adapter } = createHarness();
    const defaultStarted = await manager.start({});
    expect(defaultStarted.mode).toBe("copilot");
    expect(defaultStarted.state).toBe("active");
    await manager.stop(defaultStarted.liveId);

    const started = await manager.start({ mode: "tutor" });
    expect(started.state).toBe("tutor");

    adapter.callbacks?.onToolCalls([{ id: "t1", name: "ax_click", args: { id: "1" } }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.toolResponses[0]?.result.ok).toBe(false);

    const origSend = helper.sendLive.bind(helper);
    helper.sendLive = (id, msg) => {
      origSend(id, msg);
      if (msg.t === "live.canvas") {
        helper.onEvent?.({ t: "live.canvas.result", v: id, reqId: msg.reqId, ok: true, id: "note", action: msg.action });
      }
    };
    adapter.callbacks?.onToolCalls([
      { id: "t2", name: "canvas", args: { action: "annotate_text", rect: [0.1, 0.2, 0.3, 0.1], label: "Click here", color: "orange" } },
    ]);
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.toolResponses[1]?.result.ok).toBe(true);
    expect(helper.sent.some((m) => m.msg.t === "live.canvas" && m.msg.action === "annotate")).toBe(true);
    await manager.stop(started.liveId);
  });

  it("runs GUI calls in arrival order through one lane, non-GUI calls in parallel, and sends ONE batched toolResponse", async () => {
    const { manager, helper, adapter } = createHarness();
    const started = await manager.start({});
    const pendingExecs: Array<Record<string, unknown>> = [];
    helper.execHandler = (msg) => {
      pendingExecs.push(msg);
    };

    adapter.callbacks?.onToolCalls([
      { id: "p1", name: "click_xy", args: { x: 0.3, y: 0.4 } },
      { id: "p2", name: "click_xy", args: { x: 0.6, y: 0.5 } },
    ]);
    await new Promise((r) => setTimeout(r, 20));
    // The second click must wait for the first: pointer/focus side effects are causal.
    expect(pendingExecs).toHaveLength(1);
    expect((pendingExecs[0]!.actions as Array<Record<string, unknown>>)[0]).toMatchObject({ x: 0.3, y: 0.4 });
    helper.onEvent?.({ t: "live.exec.result", reqId: pendingExecs[0]!.reqId, ok: true, epoch: pendingExecs[0]!.epoch, completed: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(pendingExecs).toHaveLength(2);
    expect((pendingExecs[1]!.actions as Array<Record<string, unknown>>)[0]).toMatchObject({ x: 0.6, y: 0.5 });
    helper.onEvent?.({ t: "live.exec.result", reqId: pendingExecs[1]!.reqId, ok: true, epoch: pendingExecs[1]!.epoch, completed: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.toolResponseBatches).toHaveLength(1);
    expect(adapter.toolResponseBatches[0]!.map((r) => r.id)).toEqual(["p1", "p2"]);
    expect(adapter.toolResponseBatches[0]!.filter((r) => r.scheduling === "WHEN_IDLE")).toHaveLength(1);
    expect(adapter.toolResponseBatches[0]!.filter((r) => r.scheduling === "SILENT")).toHaveLength(1);
    await manager.stop(started.liveId);
  });

  it("keeps scheduling SILENT when onTurnComplete fires while an async tool is still in flight, then resets for the next turn", async () => {
    const { manager, helper, adapter } = createHarness();
    const started = await manager.start({ nativeAudioChannel: false });
    let resolvePending: (() => void) | undefined;
    helper.execHandler = (msg) => {
      resolvePending = () =>
        helper.onEvent?.({ t: "live.exec.result", reqId: msg.reqId, ok: true, epoch: msg.epoch, completed: 1 });
    };

    // Turn 1: Gemini starts an async NON_BLOCKING click, streams short speech, and sends
    // turnComplete BEFORE the 200ms hover+click+verifyAxMs finishes.
    adapter.callbacks?.onToolCalls([{ id: "async1", name: "click_xy", args: { x: 0.4, y: 0.5 } }]);
    adapter.callbacks?.onAudioOut(Buffer.alloc(960), 24000);
    adapter.callbacks?.onTurnComplete();
    await new Promise((r) => setTimeout(r, 15));

    // Tool finishes AFTER onTurnComplete -> must still get SILENT (zero duplicate second reply!).
    resolvePending?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.toolResponses[0]).toMatchObject({
      id: "async1",
      scheduling: "SILENT",
      result: { ok: true },
    });

    // Turn 2: Next turn starts cleanly with spokeSinceUserTurn === false; a silent click gets WHEN_IDLE.
    helper.execHandler = undefined;
    adapter.callbacks?.onToolCalls([{ id: "async2", name: "click_xy", args: { x: 0.6, y: 0.5 } }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.toolResponses[1]).toMatchObject({
      id: "async2",
      scheduling: "WHEN_IDLE",
      result: { ok: true },
    });

    await manager.stop(started.liveId);
  });

  it("voice interrupt flushes AI speech ONLY, preserving in-flight tools, bargeInEpoch, and drawings", async () => {
    const { manager, helper, adapter, events } = createHarness();
    const started = await manager.start({ nativeAudioChannel: false });
    // A finished click leaves its ripple on the overlay, so we verify voice interrupt never erases it.
    adapter.callbacks?.onToolCalls([{ id: "seed", name: "click_xy", args: { x: 0.4, y: 0.4 } }]);
    await new Promise((r) => setTimeout(r, 20));
    const overlaysBeforeVoiceInterrupt = events.overlays.length;
    expect(events.overlays.at(-1)?.items.length).toBeGreaterThan(0);

    let resolveExec: (() => void) | undefined;
    helper.execHandler = (msg) => {
      resolveExec = () =>
        helper.onEvent?.({ t: "live.exec.result", reqId: msg.reqId, ok: true, epoch: msg.epoch, completed: 1 });
    };

    // Dive starts speaking AND launches a slow GUI click concurrently.
    adapter.callbacks?.onAudioOut(Buffer.alloc(960), 24000);
    adapter.callbacks?.onToolCalls([{ id: "act1", name: "click_xy", args: { x: 0.5, y: 0.5 } }]);
    await new Promise((r) => setTimeout(r, 15));

    // User speaks over Dive -> server sends interrupted (reason="voice").
    adapter.callbacks?.onInterrupted();

    // Must flush AI speech (audioEpoch=1), MUST NOT bump bargeInEpoch (still 0),
    // MUST NOT erase overlay drawings, and activity must show "acting" while act1 is still running!
    expect(events.flushes).toEqual([1]);
    expect(events.overlays.length).toBe(overlaysBeforeVoiceInterrupt); // click ripple deferred until after click settles; no empty [] wipe!
    expect(events.overlays.at(-1)?.items.length).toBeGreaterThan(0);
    const latestState = events.states.at(-1);
    expect(latestState?.epoch).toBe(0);
    expect(latestState?.state).toBe("active");
    expect(latestState?.activity).toBe("acting");

    // In-flight tool finishes cleanly after voice interrupt, emits post-click ripple, and returns its response.
    resolveExec?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(events.overlays.length).toBe(overlaysBeforeVoiceInterrupt + 1);
    expect(adapter.toolResponses.some((r) => r.id === "act1" && r.result.ok === true)).toBe(true);
    await manager.stop(started.liveId);
  });

  it("syncs RPC human_override barge-in to helper, blocks stale turn audio, auto-recovers cleanly, and recovers stale epoch", async () => {
    const { manager, helper, adapter, events } = createHarness({ overrideRecoverMs: 40 });
    const started = await manager.start({ nativeAudioChannel: false });

    // Dive is speaking when user touches screen -> RPC bargeIn("human_input").
    adapter.callbacks?.onAudioOut(Buffer.alloc(960), 24000);
    expect(events.audioOuts).toHaveLength(1);

    const b = manager.bargeIn(started.liveId, "human_input");
    expect(b.epoch).toBe(1);
    expect(events.flushes).toEqual([1]);
    expect(adapter.cancelled).toBe(1);
    // Helper receives live.bargeIn so Mac InputArbiter syncs its epoch and aborts actions.
    expect(helper.sent.some((s) => s.msg.t === "live.bargeIn" && s.msg.epoch === 1)).toBe(true);
    expect(events.states.at(-1)?.state).toBe("human_override");

    // Stale audio chunk from the interrupted turn arrives 5ms later: MUST NOT break human_override or play!
    adapter.callbacks?.onAudioOut(Buffer.alloc(960), 24000);
    expect(events.audioOuts).toHaveLength(1);
    expect(events.states.at(-1)?.state).toBe("human_override");

    // Auto-recovers cleanly back to active/listening without user getting stuck in "已接管".
    await new Promise((r) => setTimeout(r, 65));
    expect(events.states.at(-1)?.state).toBe("active");
    expect(events.states.at(-1)?.activity).toBe("listening");

    // Even if an older helper lagged at epoch 0 and rejected with "stale epoch", Host resyncs and retries once!
    let execCalls = 0;
    helper.execHandler = (msg) => {
      execCalls += 1;
      if (execCalls === 1) {
        helper.onEvent?.({ t: "live.exec.result", reqId: msg.reqId, ok: false, epoch: 0, completed: 0, abortedReason: "barge_in", error: "stale epoch" });
      } else {
        helper.onEvent?.({ t: "live.exec.result", reqId: msg.reqId, ok: true, epoch: msg.epoch, completed: 1 });
      }
    };
    adapter.callbacks?.onToolCalls([{ id: "c_retry", name: "click_xy", args: { x: 0.4, y: 0.4 } }]);
    await new Promise((r) => setTimeout(r, 25));
    expect(execCalls).toBe(2);
    expect(adapter.toolResponses.at(-1)?.result.ok).toBe(true);

    await manager.stop(started.liveId);
  });

  it("normalizes '1' -> 'e1' and automatically falls back to center click when AXPress returns an error", async () => {
    const { manager, helper, adapter } = createHarness();
    const started = await manager.start({});
    const client = createConnection(helper.pipeSocketPath!);
    await new Promise<void>((resolve) => client.once("connect", resolve));

    // Push AX snapshot with element e1 at [0.2, 0.1, 0.1, 0.05] -> center [0.25, 0.125].
    const snapBuf = Buffer.from(JSON.stringify(makeAxSnapshot(3)), "utf8");
    client.write(encodeLivePipeFrame(LIVE_FRAME_AX_SNAPSHOT, 0, Buffer.alloc(0), snapBuf));
    await new Promise((r) => setTimeout(r, 25));

    const seenActions: Array<Array<Record<string, unknown>>> = [];
    helper.execHandler = (msg) => {
      const actions = msg.actions as Array<Record<string, unknown>>;
      seenActions.push(actions);
      if (actions[0]?.kind === "ax_press") {
        helper.onEvent?.({
          t: "live.exec.result",
          reqId: msg.reqId,
          ok: false,
          epoch: msg.epoch,
          completed: 0,
          abortedReason: "error",
          error: "AXPress failed (-25205)",
        });
      } else {
        helper.onEvent?.({ t: "live.exec.result", reqId: msg.reqId, ok: true, epoch: msg.epoch, completed: 1 });
      }
    };

    adapter.callbacks?.onToolCalls([{ id: "c1", name: "ax_click", args: { id: "1" } }]);
    await new Promise((r) => setTimeout(r, 25));

    expect(seenActions).toHaveLength(2);
    expect(seenActions[0]![0]).toMatchObject({ kind: "ax_press", axId: "e1", axSeq: 3 });
    expect(seenActions[1]![0]).toMatchObject({ kind: "click", x: 0.25, y: 0.125 });
    expect(adapter.toolResponses.at(-1)?.result).toMatchObject({ ok: true, fallbackUsed: "click_xy" });

    client.destroy();
    await manager.stop(started.liveId);
  });

  it("tracks activity transitions cleanly, deduplicates speechEnd, and delivers ROI before toolResponse", async () => {
    const { manager, helper, adapter, events } = createHarness({ roiWaitMs: 80 });
    const started = await manager.start({ nativeAudioChannel: false });
    const client = createConnection(helper.pipeSocketPath!);
    await new Promise<void>((resolve) => client.once("connect", resolve));

    // Duplicate speechEnd (UDP + RPC within 350ms) must fire sendAudioStreamEnd() only ONCE.
    manager.speechEnd(started.liveId);
    manager.speechEnd(started.liveId);
    expect(adapter.audioStreamEnds).toBe(1);
    expect(events.states.at(-1)?.activity).toBe("thinking");
    // Helper also receives live.status updates with activity.
    expect(helper.sent.some((s) => s.msg.t === "live.status" && s.msg.activity === "thinking")).toBe(true);

    // Speaking -> onTurnComplete -> listening.
    adapter.callbacks?.onAudioOut(Buffer.alloc(960), 24000);
    expect(events.states.at(-1)?.activity).toBe("speaking");

    // ROI frame arrives right after inspect_region -> toolResponse receives frameDelivered: true!
    adapter.callbacks?.onToolCalls([{ id: "roi1", name: "inspect_region", args: { rect: [0.1, 0.1, 0.2, 0.2] } }]);
    await new Promise((r) => setTimeout(r, 15));
    client.write(encodeLivePipeFrame(LIVE_FRAME_VIDEO, VIDEO_FLAG_IS_ROI, Buffer.alloc(0), Buffer.from("roi_jpeg")));
    await new Promise((r) => setTimeout(r, 25));
    expect(adapter.videoFrames.some((f) => f.isRoi)).toBe(true);
    expect(adapter.toolResponses.at(-1)?.result).toMatchObject({ ok: true, frameDelivered: true });

    client.destroy();
    await manager.stop(started.liveId);
  });

  it("mutes audio output when voiceEnabled: false while preserving accumulated transcripts", async () => {
    const { manager, adapter, events } = createHarness();
    const started = await manager.start({ voiceEnabled: false, nativeAudioChannel: false });

    adapter.callbacks?.onAudioOut(Buffer.alloc(960), 24000);
    expect(events.audioOuts).toHaveLength(0);
    expect(events.states.at(-1)?.activity).toBe("listening");

    // Streaming transcript deltas accumulate under one stable turn id and finalize on turnComplete.
    adapter.callbacks?.onTranscript("assistant", "已经", false);
    adapter.callbacks?.onTranscript("assistant", "打开了", false);
    adapter.callbacks?.onTurnComplete();

    const assistantTxs = events.transcripts.filter((t) => t.role === "assistant");
    expect(assistantTxs).toHaveLength(3);
    expect(new Set(assistantTxs.map((t) => t.id)).size).toBe(1);
    expect(assistantTxs.at(-1)).toMatchObject({ text: "已经打开了", final: true });

    await manager.stop(started.liveId);
  });

  it("sends live.captureNow and bypasses 1fps throttle on voice onset (silent -> MIC_FLAG_VOICE_ACTIVE)", async () => {
    const { manager, helper, adapter } = createHarness();
    const started = await manager.start({});
    const client = createConnection(helper.pipeSocketPath!);
    await new Promise<void>((resolve) => client.once("connect", resolve));

    // Arm the 1000ms video throttle with one initial frame.
    client.write(encodeLivePipeFrame(LIVE_FRAME_VIDEO, 0, Buffer.alloc(0), Buffer.from("v1")));
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.videoFrames).toHaveLength(1);

    // Rising edge: silent -> voice active triggers live.captureNow once and clears lastFrameSentAt.
    const meta = encodeAudioMeta({ sampleRate: 16000, epoch: 0, channels: 1 });
    client.write(encodeLivePipeFrame(LIVE_FRAME_MIC_UPLINK, MIC_FLAG_VOICE_ACTIVE, meta, Buffer.alloc(320)));
    // Continuous active frame right after must NOT spam live.captureNow.
    client.write(encodeLivePipeFrame(LIVE_FRAME_MIC_UPLINK, MIC_FLAG_VOICE_ACTIVE, meta, Buffer.alloc(320)));
    // Brief dip to silence + re-onset within < 700ms must stay throttled.
    client.write(encodeLivePipeFrame(LIVE_FRAME_MIC_UPLINK, MIC_FLAG_SPEECH_END, meta, Buffer.alloc(0)));
    client.write(encodeLivePipeFrame(LIVE_FRAME_MIC_UPLINK, MIC_FLAG_VOICE_ACTIVE, meta, Buffer.alloc(320)));
    await new Promise((r) => setTimeout(r, 25));

    const captureCalls = helper.sent.filter((s) => s.msg.t === "live.captureNow");
    expect(captureCalls).toHaveLength(1);

    // Immediate fresh video frame right after voice onset bypasses the 1000ms 1fps throttle!
    client.write(encodeLivePipeFrame(LIVE_FRAME_VIDEO, 0, Buffer.alloc(0), Buffer.from("v2_voice_onset")));
    await new Promise((r) => setTimeout(r, 25));
    expect(adapter.videoFrames).toHaveLength(2);

    client.destroy();
    await manager.stop(started.liveId);
  });

  it("emits at most ONE WHEN_IDLE when two separate toolCall frames arrive 3ms apart before speech (#112)", async () => {
    let releaseApp: (() => void) | undefined;
    let releaseUrl: (() => void) | undefined;
    const { manager, adapter } = createHarness({
      openRunner: (argv) =>
        new Promise<void>((resolve) => {
          if (argv[0] === "-a") releaseApp = resolve;
          else releaseUrl = resolve;
        }),
    });
    const started = await manager.start({});

    // Exact #112 reproduction: Gemini emits `open_app` then 3ms later `open_url` in separate WS frames before speaking.
    adapter.callbacks?.onToolCalls([{ id: "c_app", name: "open_app", args: { name: "Google Chrome" } }]);
    await new Promise((r) => setTimeout(r, 3));
    adapter.callbacks?.onToolCalls([{ id: "c_url", name: "open_url", args: { url: "https://lxyhome.tifenxia.cn/" } }]);
    await new Promise((r) => setTimeout(r, 15));

    // `open_app` finishes FIRST while `open_url` is still in flight -> MUST be downgraded to SILENT!
    releaseApp?.();
    await new Promise((r) => setTimeout(r, 25));
    expect(adapter.toolResponses).toHaveLength(1);
    expect(adapter.toolResponses[0]).toMatchObject({ id: "c_app", scheduling: "SILENT" });

    // `open_url` finishes LAST -> gets the single WHEN_IDLE!
    releaseUrl?.();
    await new Promise((r) => setTimeout(r, 25));
    expect(adapter.toolResponses).toHaveLength(2);
    expect(adapter.toolResponses[1]).toMatchObject({ id: "c_url", scheduling: "WHEN_IDLE" });

    const whenIdleCount = adapter.toolResponses.filter((r) => r.scheduling === "WHEN_IDLE").length;
    expect(whenIdleCount).toBe(1);

    await manager.stop(started.liveId);
  });

  it("wires 3-tier memory (RPCs, L0+L2 prompt injection, recall_context, list_workspace, manage_window, agent_sessions)", async () => {
    const prompted: Array<{ sessionId: string; text: string }> = [];
    const fakeHub = {
      listSessions: () => ({
        sessions: [
          {
            id: "codex:s1",
            agent: "codex",
            nativeId: "s1",
            title: "Fix Dive Latency",
            preview: "Working on latency",
            cwd: "/Users/dev/claude-remote",
            state: "running",
            pendingPermissions: 0,
            createdAt: 1000,
            updatedAt: 2000,
            lastSeq: 2,
            archived: false,
          },
        ],
      }),
      findSession: (id: string) =>
        id === "codex:s1"
          ? {
              id: "codex:s1",
              agent: "codex",
              nativeId: "s1",
              title: "Fix Dive Latency",
              cwd: "/Users/dev/claude-remote",
              state: "running",
              pendingPermissions: 0,
              createdAt: 1000,
              updatedAt: 2000,
              lastSeq: 2,
              archived: false,
            }
          : undefined,
      history: () => ({
        startSeq: 0,
        events: [
          {
            sessionId: "codex:s1",
            seq: 1,
            ts: 1000,
            update: { sessionUpdate: "ls_message", messageId: "m1", role: "user", content: [{ type: "text", text: "Reduce latency" }] },
          },
          {
            sessionId: "codex:s1",
            seq: 2,
            ts: 1500,
            update: { sessionUpdate: "ls_message", messageId: "m2", role: "agent", content: [{ type: "text", text: "Switched to MINIMAL thinking" }] },
          },
        ],
      }),
      prompt: async (sessionId: string, _cid: string, content: Array<{ type: string; text?: string }>) => {
        prompted.push({ sessionId, text: content[0]?.text ?? "" });
        return "steered" as const;
      },
    } as unknown as import("../src/hub.js").SessionHub;

    const { manager, adapter, events } = createHarness({ hub: fakeHub });

    // Initially needsPrompt is true.
    expect(manager.getMemory().needsPrompt).toBe(true);

    // Save pinned memory -> emits live.memory notification and clears needsPrompt.
    const saved = manager.setMemory({ markdown: "- [pin] 来学鸭官网: https://lxyhome.tifenxia.cn/" });
    expect(saved.needsPrompt).toBe(false);
    expect(events.memories.at(-1)?.markdown).toContain("lxyhome.tifenxia.cn");

    // Start injects L0 memory + L2 workspace windows + hub coding sessions into systemInstruction once.
    const started = await manager.start({});
    const sys = adapter.startOptions?.systemInstruction ?? "";
    expect(sys).toContain("lxyhome.tifenxia.cn");
    expect(sys).toContain("Fix Dive Latency");
    expect(sys).toContain("Google Chrome");

    // recall_context finds pinned memory in <15ms.
    adapter.callbacks?.onToolCalls([{ id: "m1", name: "recall_context", args: { query: "来学鸭" } }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(JSON.stringify(adapter.toolResponses.at(-1)?.result)).toContain("lxyhome.tifenxia.cn");

    // list_workspace returns both Mac windows and Hub coding sessions.
    adapter.callbacks?.onToolCalls([{ id: "w1", name: "list_workspace", args: {} }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.toolResponses.at(-1)?.result).toMatchObject({
      ok: true,
      windows: expect.arrayContaining([expect.objectContaining({ app: "Google Chrome" })]),
      agentSessions: expect.arrayContaining([expect.objectContaining({ id: "codex:s1" })]),
    });

    // manage_window(move_here) dispatches live.window and returns truthful onActiveDisplay.
    adapter.callbacks?.onToolCalls([{ id: "mw1", name: "manage_window", args: { action: "move_here", app: "Chrome" } }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.toolResponses.at(-1)?.result).toMatchObject({ ok: true, app: "Google Chrome", onActiveDisplay: true });

    // agent_sessions list / read / steer work directly against SessionHub.
    adapter.callbacks?.onToolCalls([{ id: "as1", name: "agent_sessions", args: { action: "read", sessionId: "codex:s1" } }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(JSON.stringify(adapter.toolResponses.at(-1)?.result)).toContain("MINIMAL thinking");

    adapter.callbacks?.onToolCalls([{ id: "as2", name: "agent_sessions", args: { action: "steer", sessionId: "codex:s1", text: "Run vitest" } }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(prompted).toEqual([{ sessionId: "codex:s1", text: "Run vitest" }]);

    await manager.stop(started.liveId);
  });

  it("triggers repeat-loop breaker hint when identical tool+args repeats after visualChanged=false (#122)", async () => {
    const { manager, helper, adapter } = createHarness();
    const started = await manager.start({});
    helper.execHandler = (msg) => {
      helper.onEvent?.({
        t: "live.exec.result",
        reqId: msg.reqId,
        ok: true,
        epoch: msg.epoch,
        completed: 1,
        visualChanged: false,
        visualDiff: 0.3,
      });
    };

    // First click misses (visualChanged=false).
    adapter.callbacks?.onToolCalls([{ id: "r1", name: "click_xy", args: { x: 0.53, y: 0.97 } }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.toolResponses[0]?.result).toMatchObject({ ok: true, visualChanged: false });
    expect(adapter.toolResponses[0]?.result.repeatDetected).toBeUndefined();

    // Exact same tool+args repeated in the same turn -> repeat-loop breaker fires!
    adapter.callbacks?.onToolCalls([{ id: "r2", name: "click_xy", args: { y: 0.97, x: 0.53 } }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.toolResponses[1]?.result).toMatchObject({ ok: true, visualChanged: false, repeatDetected: true });
    expect(String(adapter.toolResponses[1]?.result.hint)).toContain("Repeat detected");

    await manager.stop(started.liveId);
  });

  it("supports multi-monitor display sync, peek_display, and ax_click(text=...) with hitElement feedback", async () => {
    const { manager, helper, adapter, events } = createHarness();
    const started = await manager.start({});

    // Display switch emitted by Mac helper syncs session.displayId and notifies clients.
    helper.onEvent?.({
      t: "live.displayChanged",
      v: started.liveId,
      display: { id: "1", name: "Built-in Retina Display", w: 1512, h: 982, builtin: true },
    });
    expect(events.states.at(-1)?.displayId).toBe("1");

    // Intercept peek_display and ax_click(text=...) commands sent to Mac helper.
    const origSend = helper.sendLive.bind(helper);
    helper.sendLive = (id, msg) => {
      origSend(id, msg);
      if (msg.t === "live.peekDisplay") {
        helper.onEvent?.({
          t: "live.peekDisplay.result",
          v: id,
          reqId: msg.reqId,
          ok: true,
          display: { id: "4", name: "LG UltraGear", w: 2560, h: 1440, active: false, builtin: false },
          windows: [{ app: "Google Chrome", bundle: "com.google.Chrome", title: "Docs", displayId: "4", onActiveDisplay: false }],
          frameDelivered: true,
        });
      } else if (msg.t === "live.clickText") {
        helper.onEvent?.({
          t: "live.clickText.result",
          v: id,
          reqId: msg.reqId,
          ok: true,
          epoch: msg.epoch,
          completed: 1,
          matchedBy: "ocr",
          matchedText: "扩展程序",
          clickedPoint: [0.942, 0.052],
          hitElement: { app: "Google Chrome", role: "btn", title: "扩展程序" },
          visualChanged: true,
          visualDiff: 18.4,
        });
      }
    };

    adapter.callbacks?.onToolCalls([{ id: "pk1", name: "peek_display", args: { display: "other" } }]);
    await new Promise((r) => setTimeout(r, 320));
    expect(adapter.toolResponses.find((r) => r.id === "pk1")?.result).toMatchObject({
      ok: true,
      display: { id: "4", name: "LG UltraGear", active: false },
    });

    adapter.callbacks?.onToolCalls([{ id: "ct1", name: "ax_click", args: { text: "扩展程序", near: [0.95, 0.05] } }]);
    await new Promise((r) => setTimeout(r, 30));
    expect(adapter.toolResponses.find((r) => r.id === "ct1")?.result).toMatchObject({
      ok: true,
      matchedBy: "ocr",
      matchedText: "扩展程序",
      clickedPoint: [0.942, 0.052],
      hitElement: { app: "Google Chrome", role: "btn", title: "扩展程序" },
      visualChanged: true,
    });

    await manager.stop(started.liveId);
  });

  it("handles desktop_canvas roundtrip/dismissal and graceful end_session teardown (with voice cancellation)", async () => {
    const { manager, helper, adapter, events } = createHarness();
    const started = await manager.start({ nativeAudioChannel: false });

    const origSend = helper.sendLive.bind(helper);
    helper.sendLive = (id, msg) => {
      origSend(id, msg);
      if (msg.t === "live.canvas") {
        helper.onEvent?.({
          t: "live.canvas.result",
          v: id,
          reqId: msg.reqId,
          ok: true,
          id: msg.id ?? "nba",
          kind: "widget",
          action: msg.action,
        });
      }
    };

    adapter.callbacks?.onToolCalls([
      {
        id: "cv1",
        name: "desktop_canvas",
        args: { action: "upsert_card", id: "nba", widget: "scoreboard", home: "Lakers", homeScore: "99", away: "Celtics", awayScore: "97" },
      },
    ]);
    await new Promise((r) => setTimeout(r, 25));
    expect(adapter.toolResponses.find((r) => r.id === "cv1")?.result).toMatchObject({ ok: true, id: "nba", kind: "widget" });

    // User clicks X on native card -> helper notifies live.canvas.dismissed cleanly without crashing.
    helper.onEvent?.({ t: "live.canvas.dismissed", v: started.liveId, id: "nba" });

    // 1. Model calls end_session -> user interrupts with voice before close -> cancels pending auto-stop!
    adapter.callbacks?.onToolCalls([{ id: "bye1", name: "end_session", args: { reason: "user_goodbye" } }]);
    await new Promise((r) => setTimeout(r, 20));
    adapter.callbacks?.onTurnComplete();
    manager.steer(started.liveId, "等等，先别关");
    await new Promise((r) => setTimeout(r, 1100));
    expect(manager.hasActiveSession()).toBe(true);
    expect(events.states.at(-1)?.state).toBe("active");

    // 2. Model calls end_session again and completes farewell turn -> gracefully stops after audio tail.
    adapter.callbacks?.onToolCalls([{ id: "bye2", name: "end_session", args: { reason: "user_goodbye" } }]);
    await new Promise((r) => setTimeout(r, 20));
    adapter.callbacks?.onTurnComplete();
    await new Promise((r) => setTimeout(r, 1100));
    expect(manager.hasActiveSession()).toBe(false);
    expect(events.states.at(-1)?.state).toBe("idle");
    expect(events.states.at(-1)?.error).toBe("user_goodbye");
  });

  it("buffers startup frames during connecting, flushes onReady, clears throttle on AX change, and syncs post-action frames before toolResponse", async () => {
    let releaseConnect: (() => void) | undefined;
    const delayedAdapter = new FakeAdapter();
    delayedAdapter.connect = async (options, callbacks) => {
      delayedAdapter.startOptions = options;
      delayedAdapter.callbacks = callbacks;
      await new Promise<void>((resolve) => {
        releaseConnect = () => {
          callbacks.onReady();
          resolve();
        };
      });
    };
    const { manager, helper } = createHarness({ createAdapter: () => delayedAdapter, postActionFrameWaitMs: 120 });
    const startPromise = manager.start({});
    // Wait until pipe is listening and openLive ran.
    while (!helper.pipeSocketPath) await new Promise((r) => setTimeout(r, 5));
    const client = createConnection(helper.pipeSocketPath);
    await new Promise<void>((resolve) => client.once("connect", resolve));

    // Frame 1 arrives BEFORE adapter onReady() -> buffered (0 sent yet), then flushed immediately onReady!
    const meta1 = Buffer.from(JSON.stringify({ w: 1280, h: 720, seq: 1 }), "utf8");
    client.write(encodeLivePipeFrame(LIVE_FRAME_VIDEO, 0, meta1, Buffer.from("startup_jpeg")));
    await new Promise((r) => setTimeout(r, 25));
    expect(delayedAdapter.videoFrames).toHaveLength(0);

    releaseConnect?.();
    const started = await startPromise;
    expect(delayedAdapter.videoFrames).toHaveLength(1);

    // AX snapshot changes (`seq=2`) -> MUST clear throttle so Swift's immediately following re-tagged
    // SoM settle frame (<50ms later) is NOT dropped by MIN_SETTLE_INTERVAL_MS!
    const snapBuf = Buffer.from(JSON.stringify(makeAxSnapshot(2)), "utf8");
    client.write(encodeLivePipeFrame(LIVE_FRAME_AX_SNAPSHOT, 0, Buffer.alloc(0), snapBuf));
    await new Promise((r) => setTimeout(r, 15));
    client.write(encodeLivePipeFrame(LIVE_FRAME_VIDEO, VIDEO_FLAG_IS_SETTLE_REFINE, meta1, Buffer.from("som_seq2_jpeg")));
    await new Promise((r) => setTimeout(r, 25));
    expect(delayedAdapter.videoFrames).toHaveLength(2);

    // Post-action frame synchronization: click_xy returns visualChanged=false; host waits briefly so
    // the post-action frame (with red '+' crosshair) reaches the adapter BEFORE toolResponse is sent!
    const order: string[] = [];
    const origSendVideo = delayedAdapter.sendVideoFrame.bind(delayedAdapter);
    delayedAdapter.sendVideoFrame = (jpeg, isRoi) => {
      order.push(`video:${jpeg.toString("utf8")}`);
      origSendVideo(jpeg, isRoi);
    };
    const origSendResp = delayedAdapter.sendToolResponses.bind(delayedAdapter);
    delayedAdapter.sendToolResponses = (res) => {
      order.push(`toolResp:${res[0]?.id}`);
      origSendResp(res);
    };
    helper.execHandler = (msg) => {
      helper.onEvent?.({
        t: "live.exec.result",
        reqId: msg.reqId,
        ok: true,
        epoch: msg.epoch,
        completed: 1,
        clickedPoint: [0.31, 0.165],
        visualChanged: false,
        visualDiff: 0.4,
      });
      setTimeout(() => {
        client.write(encodeLivePipeFrame(LIVE_FRAME_VIDEO, VIDEO_FLAG_IS_SETTLE_REFINE, meta1, Buffer.from("post_click_jpeg")));
      }, 30);
    };
    delayedAdapter.callbacks?.onToolCalls([{ id: "clk1", name: "click_xy", args: { x: 0.31, y: 0.165 } }]);
    await new Promise((r) => setTimeout(r, 90));
    expect(order).toEqual(["video:post_click_jpeg", "toolResp:clk1"]);

    client.destroy();
    await manager.stop(started.liveId);
  });

  it("writes secret-redacted per-turn I/O trace to live-trace.jsonl (0600), forwards bundleId on live.window, and ignores idle adapter voice interrupts", async () => {
    const { dir, logs, manager, helper, adapter, events } = createHarness({ postActionFrameWaitMs: 0 });
    const started = await manager.start({ nativeAudioChannel: false });
    const client = createConnection(helper.pipeSocketPath!);
    await new Promise<void>((resolve) => client.once("connect", resolve));

    // Idle adapter `onInterrupted` (while not speaking/thinking) must NOT emit spurious audioFlush.
    adapter.callbacks?.onInterrupted();
    expect(events.flushes).toHaveLength(0);

    // Push frame dimensions + AX snapshot so turn context captures displayId, frontApp, frame, axSeq, axElementCount.
    const fmeta = Buffer.from(JSON.stringify({ w: 1280, h: 720, seq: 9 }), "utf8");
    client.write(encodeLivePipeFrame(LIVE_FRAME_VIDEO, 0, fmeta, Buffer.from("frame9")));
    client.write(encodeLivePipeFrame(LIVE_FRAME_AX_SNAPSHOT, 0, Buffer.alloc(0), Buffer.from(JSON.stringify(makeAxSnapshot(7)), "utf8")));
    await new Promise((r) => setTimeout(r, 25));

    // Steer with an inline secret & API key -> must be redacted in BOTH logs and live-trace.jsonl!
    manager.steer(started.liveId, "登录 password=SuperSecret123 key=AIzaSy1234567890abcdefghijk 并打开 Chrome");

    // Forward bundleId through manage_window -> live.window!
    adapter.callbacks?.onToolCalls([
      { id: "w_bundle", name: "manage_window", args: { action: "move_here", app: "Google Chrome" } },
      { id: "t_secret", name: "type_text", args: { text: "MyTopSecretPass!999" } },
    ]);
    await new Promise((r) => setTimeout(r, 35));

    const winMsg = helper.sent.find((s) => s.msg.t === "live.window");
    expect(winMsg?.msg).toMatchObject({ t: "live.window", action: "move_here", app: "Google Chrome" });

    adapter.callbacks?.onTranscript("assistant", "已经帮你把 Chrome 移过来了。", true);
    adapter.callbacks?.onTurnComplete();
    await new Promise((r) => setTimeout(r, 15));

    const tracePath = join(dir, "live-trace.jsonl");
    if (process.platform !== "win32") {
      expect(statSync(tracePath).mode & 0o777).toBe(0o600);
    }
    const rawTrace = readFileSync(tracePath, "utf8");
    expect(rawTrace).not.toContain("SuperSecret123");
    expect(rawTrace).not.toContain("AIzaSy1234567890abcdefghijk");
    expect(rawTrace).not.toContain("MyTopSecretPass!999");

    const lines = rawTrace.trim().split("\n").map((l) => JSON.parse(l) as LiveTurnTraceRecord);
    const turn = lines.find((l) => l.inputSource === "steer");
    expect(turn).toBeDefined();
    expect(turn!.displayId).toBe("main");
    expect(turn!.frontApp).toBe("com.apple.Safari");
    expect(turn!.frame).toMatchObject({ w: 1280, h: 720, seq: 9 });
    expect(turn!.axSeq).toBe(7);
    expect(turn!.axElementCount).toBe(2);
    expect(turn!.inputText).toContain("password=[REDACTED]");
    expect(turn!.outputText).toContain("已经帮你把 Chrome 移过来了");
    expect(turn!.toolCalls).toHaveLength(2);
    expect(turn!.toolCalls[1]).toMatchObject({ name: "type_text", args: "text=<19c>", ok: true });
    expect(typeof turn!.toolCalls[0]?.latencyMs).toBe("number");

    const joinedLogs = logs.join("\n");
    expect(joinedLogs).not.toContain("SuperSecret123");
    expect(joinedLogs).not.toContain("MyTopSecretPass!999");
    expect(joinedLogs).toContain("[live] turn ");
    expect(sanitizeLiveTraceText("token=abc12345 password=xyz")).toBe("token=[REDACTED] password=[REDACTED]");

    client.destroy();
    await manager.stop(started.liveId);
  });

  it("never bumps steeringRev on passive handsfree speechEnd or short noise, differentiates PTT vs handsfree audioStreamEnd, and supersedes only on genuine new voice turns", async () => {
    const { manager, helper, adapter } = createHarness({ postActionFrameWaitMs: 0 });
    const started = await manager.start({ nativeAudioChannel: false });
    const client = createConnection(helper.pipeSocketPath!);
    await new Promise<void>((resolve) => client.once("connect", resolve));

    // Hold Turn #1's tool in flight so we can observe steeringRev behavior while a tool runs.
    let releaseExec: (() => void) | undefined;
    helper.execHandler = (msg) => {
      releaseExec = () =>
        helper.onEvent?.({ t: "live.exec.result", reqId: msg.reqId, ok: true, epoch: msg.epoch, completed: 1 });
    };

    adapter.callbacks?.onTranscript("user", "在终端里运行测试", false);
    adapter.callbacks?.onToolCalls([{ id: "term1", name: "click_xy", args: { x: 0.4, y: 0.4 } }]);
    await new Promise((r) => setTimeout(r, 20));

    // 1. Passive handsfree MIC_FLAG_SPEECH_END on gemini-bidi MUST NOT send audioStreamEnd AND MUST NOT bump steeringRev!
    const meta = encodeAudioMeta({ sampleRate: 16000, epoch: 0, channels: 1 });
    client.write(encodeLivePipeFrame(LIVE_FRAME_MIC_UPLINK, MIC_FLAG_SPEECH_END, meta, Buffer.alloc(0)));
    await new Promise((r) => setTimeout(r, 25));
    expect(adapter.audioStreamEnds).toBe(0);
    expect(helper.sent.filter((s) => s.msg.t === "live.steering")).toHaveLength(0);

    // 2. Explicit RPC PTT speechEnd() DOES forward sendAudioStreamEnd(), and STILL does NOT bump steeringRev!
    manager.speechEnd(started.liveId);
    expect(adapter.audioStreamEnds).toBe(1);
    expect(helper.sent.filter((s) => s.msg.t === "live.steering")).toHaveLength(0);

    // 3. Tiny room-noise transcript (< 4 meaningful chars) while tool is running MUST NOT bump steeringRev!
    adapter.callbacks?.onTranscript("user", "嗯。", false);
    expect(helper.sent.filter((s) => s.msg.t === "live.steering")).toHaveLength(0);

    // 4. Genuine NEW voice utterance (>= 4 meaningful chars from a new turn) while Turn #1's tool is running BUMPS steeringRev!
    adapter.callbacks?.onTranscript("user", "算了别执行了", true);
    const steeringMsgs = helper.sent.filter((s) => s.msg.t === "live.steering");
    expect(steeringMsgs).toHaveLength(1);
    expect(steeringMsgs[0]?.msg).toMatchObject({ t: "live.steering", steeringRev: 1 });

    releaseExec?.();
    await new Promise((r) => setTimeout(r, 20));
    client.destroy();
    await manager.stop(started.liveId);
  });

  it("finalizes open user transcript on handleToolCalls and emitSpeechEnd so tool-only turns never bleed across turns", async () => {
    const { dir, manager, adapter, events } = createHarness({ postActionFrameWaitMs: 0 });
    const started = await manager.start({ nativeAudioChannel: false });

    // Turn #1: user speaks interim transcript, then tool-only turn runs with ZERO assistant speech and ZERO onTurnComplete.
    adapter.callbacks?.onTranscript("user", "关闭吧", false);
    adapter.callbacks?.onToolCalls([{ id: "t1", name: "click_xy", args: { x: 0.2, y: 0.2 } }]);
    await new Promise((r) => setTimeout(r, 25));

    // Turn #2: user speaks a completely new command -> MUST NOT concatenate "关闭吧" onto "打开微信"!
    adapter.callbacks?.onTranscript("user", "打开", false);
    adapter.callbacks?.onTranscript("user", "微信", false);
    adapter.callbacks?.onToolCalls([{ id: "t2", name: "open_app", args: { name: "WeChat" } }]);
    await new Promise((r) => setTimeout(r, 25));
    adapter.callbacks?.onTurnComplete();
    await new Promise((r) => setTimeout(r, 20));

    const finalUsers = events.transcripts.filter((t) => t.role === "user" && t.final);
    expect(finalUsers.map((t) => t.text)).toEqual(["关闭吧", "打开微信"]);

    const lines = readFileSync(join(dir, "live-trace.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as LiveTurnTraceRecord);
    expect(lines.map((l) => l.inputText)).toEqual(["关闭吧", "打开微信"]);

    await manager.stop(started.liveId);
  });

  it("executes multi-clause fast commands mid-speech while voice is active and deduplicates every cloud call cleanly with zero double-toggles", async () => {
    const opened: string[][] = [];
    const { manager, helper, adapter } = createHarness({
      postActionFrameWaitMs: 0,
      openRunner: async (argv) => {
        opened.push(argv);
      },
    });
    const started = await manager.start({ nativeAudioChannel: false });
    const client = createConnection(helper.pipeSocketPath!);
    await new Promise<void>((resolve) => client.once("connect", resolve));

    // Mark mic actively speaking (`wasVoiceActive = true`) — mid-speech speculator must STILL fire!
    const meta = encodeAudioMeta({ sampleRate: 16000, epoch: 0, channels: 1 });
    client.write(encodeLivePipeFrame(LIVE_FRAME_MIC_UPLINK, MIC_FLAG_VOICE_ACTIVE, meta, Buffer.alloc(320)));
    await new Promise((r) => setTimeout(r, 15));

    // Clause 1 completes at `，` while user is STILL speaking -> opens Ghostty immediately!
    adapter.callbacks?.onTranscript("user", "打开 Ghostty，", false);
    await new Promise((r) => setTimeout(r, 25));
    expect(opened.some((argv) => argv.some((a) => /ghostty/i.test(a)))).toBe(true);
    const openCountAfterClause1 = opened.length;

    // Clause 2 completes at `，` while user is STILL speaking -> enters fullscreen immediately!
    adapter.callbacks?.onTranscript("user", "然后全屏，", false);
    await new Promise((r) => setTimeout(r, 25));
    const fullscreenSent = helper.sent.filter((s) => s.msg.t === "live.window" && s.msg.action === "fullscreen");
    expect(fullscreenSent).toHaveLength(1);

    // Final user transcript arrives -> trailing clause fires IMMEDIATELY at 0ms (no 160ms wait)!
    adapter.callbacks?.onTranscript("user", "再把字体放大三次", true);
    await new Promise((r) => setTimeout(r, 25));
    const isProbe = (m: Record<string, unknown>) =>
      Array.isArray(m.actions) && (m.actions as Array<Record<string, unknown>>).every((a) => a.kind === "wait");
    const keyExecs = helper.sent.filter((s) => s.msg.t === "live.exec" && !isProbe(s.msg));
    expect(keyExecs).toHaveLength(1);
    expect((keyExecs[0]?.msg.actions as Array<Record<string, unknown>>)).toHaveLength(3);

    // Passive handsfree speechEnd arrives BEFORE cloud model responds -> MUST NOT clear fastCmdStates!
    client.write(encodeLivePipeFrame(LIVE_FRAME_MIC_UPLINK, MIC_FLAG_SPEECH_END, meta, Buffer.alloc(0)));
    await new Promise((r) => setTimeout(r, 15));

    // Cloud model now emits all 3 slim ACTION_TOOLS calls -> EVERY call MUST dedup cleanly (`alreadyExecutedLocally: true`)!
    adapter.callbacks?.onToolCalls([
      { id: "mc1", name: "window", args: { action: "open", app: "Ghostty" } },
      { id: "mc2", name: "window", args: { action: "fullscreen" } },
      { id: "mc3", name: "press_key", args: { key: "=", mods: ["meta"], repeat: 3 } },
    ]);
    await new Promise((r) => setTimeout(r, 30));

    expect(adapter.toolResponses).toHaveLength(3);
    for (const r of adapter.toolResponses) {
      expect(r.result).toMatchObject({ ok: true, alreadyExecutedLocally: true });
    }
    // Zero double-open, zero double-fullscreen toggle, zero double-zoom!
    expect(opened).toHaveLength(openCountAfterClause1);
    expect(helper.sent.filter((s) => s.msg.t === "live.window" && s.msg.action === "fullscreen")).toHaveLength(1);
    expect(helper.sent.filter((s) => s.msg.t === "live.exec" && !isProbe(s.msg))).toHaveLength(1);

    client.destroy();
    await manager.stop(started.liveId);
  });

  it("forwards rich patch_svg and get_svg fields (patched, matchedCount, rawSvg, elementSummary) from helper canvas results", async () => {
    const { manager, helper, adapter } = createHarness({ postActionFrameWaitMs: 0 });
    const started = await manager.start({ nativeAudioChannel: false });

    const origSend = helper.sendLive.bind(helper);
    helper.sendLive = (id, msg) => {
      origSend(id, msg);
      if (msg.t === "live.canvas" && msg.action === "patch_svg") {
        helper.onEvent?.({
          t: "live.canvas.result",
          v: id,
          reqId: msg.reqId,
          ok: false,
          id: "art_1",
          kind: "svg",
          patched: false,
          matchedCount: 0,
          error: "find substring not found in SVG",
          elementSummary: ["<circle cx=\"500\" cy=\"500\" r=\"200\" fill=\"#fff\"/>"],
        });
      } else if (msg.t === "live.canvas" && msg.action === "get_svg") {
        helper.onEvent?.({
          t: "live.canvas.result",
          v: id,
          reqId: msg.reqId,
          ok: true,
          id: "art_1",
          kind: "svg",
          rect: [0.73, 0.05, 0.24, 0.28],
          rawSvg: "<svg viewBox=\"0 0 1000 1000\"><circle cx=\"500\" cy=\"500\" r=\"200\"/></svg>",
          elementSummary: ["<circle cx=\"500\" cy=\"500\" r=\"200\"/>"],
        });
      }
    };

    adapter.callbacks?.onToolCalls([
      { id: "ps1", name: "canvas", args: { action: "patch_svg", id: "art_1", find: "missing", replace: "x" } },
      { id: "gs1", name: "canvas", args: { action: "get_svg", id: "art_1" } },
    ]);
    await new Promise((r) => setTimeout(r, 30));

    expect(adapter.toolResponses.find((r) => r.id === "ps1")?.result).toMatchObject({
      ok: false,
      patched: false,
      matchedCount: 0,
      elementSummary: ["<circle cx=\"500\" cy=\"500\" r=\"200\" fill=\"#fff\"/>"],
    });
    expect(adapter.toolResponses.find((r) => r.id === "gs1")?.result).toMatchObject({
      ok: true,
      id: "art_1",
      rawSvg: "<svg viewBox=\"0 0 1000 1000\"><circle cx=\"500\" cy=\"500\" r=\"200\"/></svg>",
      elementSummary: ["<circle cx=\"500\" cy=\"500\" r=\"200\"/>"],
    });

    await manager.stop(started.liveId);
  });

  it("launches non-blocking shadow ear on gemini-bidi, tees audio + silence tail, fires open_app mid-speech before speechEnd, refreshes frame, emits live captions, and dedups cloud window(open)", async () => {
    const opened: string[][] = [];
    const shadowEar = new FakeShadowEar();
    const { manager, helper, adapter, events } = createHarness({
      postActionFrameWaitMs: 0,
      openRunner: async (argv) => {
        opened.push(argv);
      },
      createShadowEar: () => shadowEar,
    });
    const started = await manager.start({ profileId: "gemini-4-live", nativeAudioChannel: false });
    expect(shadowEar.connectCalls).toBe(1);
    expect(shadowEar.isReady).toBe(true);

    const client = createConnection(helper.pipeSocketPath!);
    await new Promise<void>((resolve) => client.once("connect", resolve));

    // Arm 1fps video throttle with an initial frame before user speaks.
    client.write(encodeLivePipeFrame(LIVE_FRAME_VIDEO, 0, Buffer.alloc(0), Buffer.from("frame_before_safari")));
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.videoFrames).toHaveLength(1);

    // User starts speaking (wasVoiceActive = true) — mic PCM tees into shadowEar.
    const speechPcm = Buffer.alloc(640, 0x33);
    const meta = encodeAudioMeta({ sampleRate: 16000, epoch: 0, channels: 1 });
    client.write(encodeLivePipeFrame(LIVE_FRAME_MIC_UPLINK, MIC_FLAG_VOICE_ACTIVE, meta, speechPcm));
    await new Promise((r) => setTimeout(r, 20));
    expect(shadowEar.sentAudio.some((c) => !c.isZero && c.bytes === 640 && c.sampleRate === 16000)).toBe(true);

    // Also verify RPC audio path tees into shadowEar.
    manager.ingestRpcAudio(started.liveId, Buffer.alloc(320, 0x44).toString("base64"), 16000, false);
    expect(shadowEar.sentAudio.some((c) => !c.isZero && c.bytes === 320)).toBe(true);

    const captureBeforeFastOpen = helper.sent.filter((s) => s.msg.t === "live.captureNow").length;

    // BEFORE speechEnd (user is STILL speaking!), shadow ear streams Chinese interim words!
    shadowEar.callbacks?.onActivityStart();
    shadowEar.callbacks?.onInterimTranscript("打开 Safari 浏览器看");
    await new Promise((r) => setTimeout(r, 30));

    // 1. open_app("Safari") executed IMMEDIATELY mid-speech!
    expect(opened.some((argv) => argv.some((a) => /safari/i.test(a)))).toBe(true);
    const openCountAfterInterim = opened.length;

    // 2. Mid-speech open_app requested fresh captureNow & cleared frame throttle so Gemini immediately sees Safari!
    expect(helper.sent.filter((s) => s.msg.t === "live.captureNow").length).toBeGreaterThan(captureBeforeFastOpen);
    client.write(encodeLivePipeFrame(LIVE_FRAME_VIDEO, 0, Buffer.alloc(0), Buffer.from("frame_with_safari")));
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.videoFrames).toHaveLength(2);

    // 3. Instant live user interim caption (final: false) was emitted while models/gemini-4-live is still silent!
    const shadowUserCaptions = events.transcripts.filter((t) => t.role === "user");
    expect(shadowUserCaptions).toHaveLength(1);
    expect(shadowUserCaptions[0]).toMatchObject({ text: "打开 Safari 浏览器看", final: false });
    const bubbleId = shadowUserCaptions[0]!.id;

    // 4. Shadow ear finalizes full utterance -> updates SAME bubble id, does NOT double-open Safari.
    shadowEar.callbacks?.onFinalTranscript("打开 Safari 浏览器看一下 Gmail 邮件");
    await new Promise((r) => setTimeout(r, 20));
    expect(opened).toHaveLength(openCountAfterInterim);
    expect(events.transcripts.filter((t) => t.role === "user").at(-1)).toMatchObject({
      id: bubbleId,
      text: "打开 Safari 浏览器看一下 Gmail 邮件",
      final: false,
    });

    // 5. Passive silence tail ticks into shadow ear after mic pauses (100ms zero-PCM chunks, capped at 8 = 800ms).
    await new Promise((r) => setTimeout(r, 980));
    const zeroTailCount = shadowEar.sentAudio.filter((c) => c.isZero && c.bytes === 3200).length;
    expect(zeroTailCount).toBe(8);

    // 6. Later, models/gemini-4-live emits authoritative user transcript -> seamlessly replaces SAME bubble (no garbled concat!).
    adapter.callbacks?.onTranscript("user", "打开 Safari 浏览器看一下 Gmail 邮件", false);
    const afterModelTx = events.transcripts.filter((t) => t.role === "user").at(-1);
    expect(afterModelTx).toMatchObject({
      id: bubbleId,
      text: "打开 Safari 浏览器看一下 Gmail 邮件",
      final: false,
    });

    // 7. models/gemini-4-live emits slim `window(action="open", app="Safari")` -> deduplicated with ZERO second openRunner call!
    adapter.callbacks?.onToolCalls([{ id: "w_open_1", name: "window", args: { action: "open", app: "Safari" } }]);
    await new Promise((r) => setTimeout(r, 30));
    expect(opened).toHaveLength(openCountAfterInterim);
    expect(adapter.toolResponses.find((r) => r.id === "w_open_1")?.result).toMatchObject({
      ok: true,
      alreadyExecutedLocally: true,
    });

    // 8. stop() closes shadowEar cleanly.
    client.destroy();
    await manager.stop(started.liveId);
    expect(shadowEar.closed).toBe(true);
  });

  it("never blocks start() when shadow ear fails to connect offline", async () => {
    const failingShadow = new FakeShadowEar();
    failingShadow.connectError = new Error("offline network unreachable");
    const { manager } = createHarness({
      createShadowEar: () => failingShadow,
    });
    const started = await manager.start({ profileId: "gemini-4-live" });
    expect(started.state).toBe("active");
    expect(failingShadow.connectCalls).toBe(1);
    await manager.stop(started.liveId);
  });

  it("never lets delayed shadowEar final transcripts bump steeringRev to abort an in-flight click, and blocks acoustic echo fastCmd re-triggers", async () => {
    const opened: string[][] = [];
    const shadowEar = new FakeShadowEar();
    const { manager, helper, adapter } = createHarness({
      postActionFrameWaitMs: 0,
      openRunner: async (argv) => {
        opened.push(argv);
      },
      createShadowEar: () => shadowEar,
    });
    const started = await manager.start({ profileId: "gemini-4-live", nativeAudioChannel: false });

    // Hold Turn #1's click in flight so we can verify delayed shadowEar final=true never bumps steeringRev.
    let releaseClick: (() => void) | undefined;
    helper.execHandler = (msg) => {
      releaseClick = () =>
        helper.onEvent?.({ t: "live.exec.result", reqId: msg.reqId, ok: true, epoch: msg.epoch, completed: 1 });
    };

    // 1. User finishes speaking; Gemini emits user transcript and immediately dispatches a click.
    adapter.callbacks?.onTranscript("user", "把上面的 Thought for 8s 点开", false);
    adapter.callbacks?.onToolCalls([{ id: "clk_t1", name: "click_xy", args: { x: 0.72, y: 0.08 } }]);
    await new Promise((r) => setTimeout(r, 15));

    // 2. 15ms later (exact live-7c9dd5b95341 race!), shadowEar flushes its `final=true` for the SAME utterance!
    shadowEar.callbacks?.onFinalTranscript("把上面的 Thought for 8s 点开");
    await new Promise((r) => setTimeout(r, 15));

    // MUST NOT emit `live.steering` / bump `steeringRev` to kill the in-flight click!
    expect(helper.sent.filter((s) => s.msg.t === "live.steering")).toHaveLength(0);

    // Click finishes cleanly.
    releaseClick?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.toolResponses.find((r) => r.id === "clk_t1")?.result.ok).toBe(true);

    // 3. Dive speaks "打开微信聊天了。" and audio tail keeps updating lastAssistantSpokenAt.
    adapter.callbacks?.onTranscript("assistant", "打开微信聊天了。", true);
    adapter.callbacks?.onAudioOut(Buffer.alloc(960), 24000);
    adapter.callbacks?.onTurnComplete();
    await new Promise((r) => setTimeout(r, 15));

    // 4. Acoustic echo "打开微信。" leaks into shadowEar right after TTS -> MUST NOT re-fire open_app("WeChat")!
    const opensBeforeEcho = opened.length;
    shadowEar.callbacks?.onFinalTranscript("打开微信。");
    await new Promise((r) => setTimeout(r, 25));
    expect(opened).toHaveLength(opensBeforeEcho);

    await manager.stop(started.liveId);
  });

  it("Wave 5: scrolls at from=[x,y] with direction='down', returns region AX elements on inspect, resolves canvas move by title without moving SVG, routes prose patch_svg to AI synth, and blocks duplicate submit type_text", async () => {
    const { manager, helper, adapter } = createHarness({ postActionFrameWaitMs: 0 });
    const started = await manager.start({ profileId: "gemini-4-live", nativeAudioChannel: false });
    const client = createConnection(helper.pipeSocketPath!);
    await new Promise<void>((resolve) => client.once("connect", resolve));

    // Push AX snapshot with AirPlay button inside inspected region.
    const snap: LiveAxSnapshot = {
      ...makeAxSnapshot(5),
      elements: [
        { id: "e1", r: "textarea", t: "Input", b: [0.7, 0.85, 0.25, 0.08], ax: ["press"] },
        { id: "e54", r: "btn", t: "隔空播放", b: [0.535, 0.508, 0.015, 0.015], ax: ["press"] },
      ],
    };
    client.write(encodeLivePipeFrame(LIVE_FRAME_AX_SNAPSHOT, 0, Buffer.alloc(0), Buffer.from(JSON.stringify(snap), "utf8")));
    await new Promise((r) => setTimeout(r, 25));

    const canvasSent: Array<Record<string, unknown>> = [];
    const execSent: Array<Array<Record<string, unknown>>> = [];
    const origSend = helper.sendLive.bind(helper);
    helper.sendLive = (id, msg) => {
      origSend(id, msg);
      if (msg.t === "live.canvas") {
        canvasSent.push(msg);
        helper.onEvent?.({
          t: "live.canvas.result",
          v: id,
          reqId: msg.reqId,
          ok: true,
          id: msg.id ?? "obj_1",
          kind: msg.action === "upsert_card" ? "card" : "svg",
        });
      }
    };
    helper.execHandler = (msg) => {
      execSent.push(msg.actions as Array<Record<string, unknown>>);
      helper.onEvent?.({
        t: "live.exec.result",
        reqId: msg.reqId,
        ok: true,
        epoch: msg.epoch,
        completed: (msg.actions as unknown[]).length,
        visualChanged: true,
      });
    };

    // 1. pointer_action(kind="scroll", from=[0.18, 0.45], direction="down") MUST scroll at (0.18, 0.45) with dy < 0 (NEVER default 0.5, 0.5!).
    adapter.callbacks?.onToolCalls([
      { id: "sc1", name: "pointer_action", args: { kind: "scroll", from: [0.18, 0.45], direction: "down", amount: 500 } },
    ]);
    await new Promise((r) => setTimeout(r, 25));
    expect(execSent[0]?.[0]).toMatchObject({ kind: "scroll", x: 0.18, y: 0.45, dx: 0, dy: -500 });

    // 2. inspect(kind="region", rect=[510, 500, 60, 40]) returns exact AX elements inside that zoomed region!
    adapter.callbacks?.onToolCalls([
      { id: "ins1", name: "inspect", args: { kind: "region", rect: [510, 500, 60, 40] } },
    ]);
    await new Promise((r) => setTimeout(r, 55));
    const insRes = adapter.toolResponses.find((r) => r.id === "ins1")?.result as Record<string, unknown>;
    expect(insRes.ok).toBe(true);
    expect(insRes.elements).toEqual(expect.arrayContaining([expect.objectContaining({ id: "e54", t: "隔空播放" })]));

    // 3. Canvas: create SVG dog + 2 cards ("费城76人近期比分", "近期黄金价格"), then move by `find="近期黄金价格"` -> MUST move THAT exact card, NOT the dog SVG!
    adapter.callbacks?.onToolCalls([
      { id: "cv_dog", name: "canvas", args: { action: "svg", id: "svg_dog", anchor: "bottom-right", svg: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="20"/></svg>' } },
    ]);
    await new Promise((r) => setTimeout(r, 20));
    adapter.callbacks?.onToolCalls([
      { id: "cv_c1", name: "canvas", args: { action: "card", id: "card_76ers", anchor: "top-left", title: "费城76人近期比分", widget: "scoreboard", home: "76人", away: "活塞" } },
      { id: "cv_c2", name: "canvas", args: { action: "card", id: "card_gold", anchor: "top-left", title: "近期黄金价格", widget: "card", body: "3650美元" } },
    ]);
    await new Promise((r) => setTimeout(r, 25));
    adapter.callbacks?.onToolCalls([
      { id: "cv_mv", name: "canvas", args: { action: "move", find: "近期黄金价格", anchor: "center-left" } },
    ]);
    await new Promise((r) => setTimeout(r, 25));
    const moveMsg = canvasSent.find((m) => m.action === "move");
    expect(moveMsg?.id).toBe("card_gold");

    // 4. Duplicate submit type_text in the same user turn is blocked cleanly (no double-sending!).
    adapter.callbacks?.onTranscript("user", "输入测试", true);
    adapter.callbacks?.onToolCalls([{ id: "tp1", name: "type_text", args: { text: "测试消息", submit: true } }]);
    await new Promise((r) => setTimeout(r, 25));
    const execCountAfterFirst = execSent.length;
    adapter.callbacks?.onToolCalls([{ id: "tp2", name: "type_text", args: { text: "测试消息2", submit: true } }]);
    await new Promise((r) => setTimeout(r, 25));
    expect(execSent.length).toBe(execCountAfterFirst);
    expect(adapter.toolResponses.find((r) => r.id === "tp2")?.result).toMatchObject({ ok: true, alreadySubmitted: true });

    // 5. click(x=0.15, y=760, text="电表&智睿源..") propagates near=[0.15,0.76], strips "..", and falls back to click_xy(0.15,0.76) when OCR misses!
    const clickTextCalls: Array<Record<string, unknown>> = [];
    const prevSend = helper.sendLive.bind(helper);
    helper.sendLive = (id, msg) => {
      prevSend(id, msg);
      if (msg.t === "live.clickText") {
        clickTextCalls.push(msg);
        helper.onEvent?.({
          t: "live.clickText.result",
          v: id,
          reqId: msg.reqId,
          ok: false,
          epoch: msg.epoch,
          completed: 0,
          error: "not found",
        });
      }
    };
    const execCountBeforeClick = execSent.length;
    adapter.callbacks?.onToolCalls([
      { id: "clk_fb", name: "click", args: { x: 0.15, y: 760, text: "电表&智睿源.." } },
    ]);
    await new Promise((r) => setTimeout(r, 30));
    expect(clickTextCalls[0]).toMatchObject({ text: "电表&智睿源", near: [0.15, 0.76] });
    expect(execSent[execCountBeforeClick]?.[0]).toMatchObject({ kind: "click", x: 0.15, y: 0.76 });
    expect(adapter.toolResponses.find((r) => r.id === "clk_fb")?.result.ok).toBe(true);

    client.destroy();
    await manager.stop(started.liveId);
  });
});
