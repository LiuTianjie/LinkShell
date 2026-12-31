import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Configuration = { requestId: number; screen: number; maxWidth: number; maxFps?: number; paused: boolean; inputGeneration?: number };
type Applied = { screen: number; width: number; height: number; maxFps: number; paused: boolean; generation?: number };
type Control = {
  start: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  listener?: { state?: (s: Record<string, unknown>) => void };
};
type Message = Record<string, unknown> & { session?: Record<string, unknown> };
type CaptureEvents = { frame(unit: Buffer, key: boolean): void; resized?(): void; exit(message?: string): void };
type FakeCapture = { on: CaptureEvents; end: ReturnType<typeof vi.fn>; key: ReturnType<typeof vi.fn>; gone: Promise<void> };

const dependencies = vi.hoisted(() => ({ helper: undefined as FakeHelper | undefined, controls: [] as Control[] }));

vi.mock("../src/input.js", async (original) => {
  const actual = await original<typeof import("../src/input.js")>();
  return {
    ...actual,
    inputApp: () => dependencies.helper,
    closeInputApp: vi.fn(),
    macAppSupported: () => true,
    InputControl: class {
      start = vi.fn(async (_screen: number) => {});
      send = vi.fn((_event: unknown) => {});
      stop = vi.fn();
      listener?: { state?: (s: Record<string, unknown>) => void };
      constructor(listener?: { state?: (s: Record<string, unknown>) => void }) {
        this.listener = listener;
        dependencies.controls.push(this);
      }
    },
  };
});

import { RTCPeerConnection } from "werift";
import { DirectPeer } from "../src/direct.js";
import { ScreenShare } from "../src/screen.js";
import { SCREEN_IDLE, viewerPage } from "../src/screen-viewer.js";

const displays = [
  { index: 0, screen: 0, name: "A", w: 1920, h: 1080 },
  { index: 1, screen: 1, name: "B", w: 2560, h: 1440 },
];

function applied(next: Configuration): Applied {
  const target = displays.find((display) => display.screen === next.screen)!;
  const width = Math.min(next.maxWidth, target.w);
  return { screen: next.screen, width, height: width * target.h / target.w, maxFps: next.maxFps ?? 60, paused: next.paused, generation: next.inputGeneration };
}

class FakeHelper {
  supportsConfiguration = true;
  supportsNativeTransport = false;
  supportsMic = false;
  trusted = true;
  routes = new Map<string, (message: Record<string, unknown>) => void>();
  statusWatchers = new Set<(status: { trusted: boolean; app: string }) => void>();
  access = vi.fn(async () => ({
    trusted: this.trusted,
    recording: true,
    app: "LinkShell",
    video: true,
    videoReconfigure: this.supportsConfiguration,
    ...(this.supportsNativeTransport ? { nativeTransport: true, chroma444: true } : {}),
    ...(this.supportsMic ? { mic: true, micInstalled: true } : {}),
    keys: true,
    preview: false,
  }));
  displays = vi.fn(async () => displays);
  offerVideo = vi.fn(async (id: string, _offer: unknown, route: (message: Record<string, unknown>) => void) => {
    this.routes.set(id, route);
    route({ t: "rtc.offer", v: id, sdp: "fake-screen-offer" });
  });
  offerNativeVideo = vi.fn(async (id: string, offer: Record<string, unknown>, route: (message: Record<string, unknown>) => void) => {
    this.routes.set(id, route);
    route({ t: "native.offer", v: id, offer: "{\"port\":44100}", chroma: offer.chroma ?? "444", ltr: true });
  });
  configureVideo = vi.fn(async (_id: string, next: Configuration): Promise<Applied> => applied(next));
  configureNativeVideo = vi.fn(async (_id: string, next: Configuration): Promise<Applied> => applied(next));
  setNativeAudio = vi.fn();
  setNativeMic = vi.fn();
  installMic = vi.fn();
  requestMicStatus = vi.fn();
  ask = vi.fn(async () => {});
  watchStatus = vi.fn((watcher: (status: { trusted: boolean; app: string }) => void) => {
    this.statusWatchers.add(watcher);
    return () => { this.statusWatchers.delete(watcher); };
  });
  currentStatus = vi.fn(() => ({ trusted: this.trusted, app: "LinkShell" }));
  endVideo = vi.fn((id: string) => { this.routes.delete(id); });
  endNativeVideo = vi.fn((id: string) => { this.routes.delete(id); });
  signal = vi.fn();
}

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = this.OPEN;
  messages: Message[] = [];
  frames: Buffer[] = [];
  send = vi.fn((message: string | Buffer) => {
    if (typeof message === "string") this.messages.push(JSON.parse(message) as Message);
    else this.frames.push(message);
  });
  close = vi.fn(() => {
    if (this.readyState !== this.OPEN) return;
    this.readyState = 3;
    this.emit("close");
  });
  terminate = vi.fn(() => this.close());
  receive(message: object) { this.emit("message", Buffer.from(JSON.stringify(message)), false); }
  sessions(kind: string) { return this.messages.flatMap((message) => message.session?.t === kind ? [message.session] : []); }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// Explicit microtask turns keep deferred helper replies under the test's control.
async function settle() { for (let turn = 0; turn < 30; turn++) await Promise.resolve(); }

function configure(requestId: number, changes: Record<string, unknown> = {}) {
  return { t: "screen.configure", requestId, display: 0, width: 1920, maxFps: 60, paused: false, ...changes };
}

function input(socket: FakeSocket, event: Record<string, unknown>) {
  socket.receive({ ...event, screenGeneration: socket.sessions("configured").at(-1)?.generation });
}

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const hosts: ScreenShare[] = [];
const sockets: FakeSocket[] = [];

async function receiver(supportsConfiguration = true, wantsVideo = true, captureResult?: (running: FakeCapture) => Promise<FakeCapture>) {
  const helper = new FakeHelper();
  helper.supportsConfiguration = supportsConfiguration;
  dependencies.helper = helper;
  const host = new ScreenShare(() => {});
  hosts.push(host);
  const internals = host as unknown as {
    displays: typeof displays;
    listDisplays(): Promise<typeof displays>;
    capture(...args: unknown[]): Promise<unknown>;
    stream(socket: FakeSocket, display: number, relayed: boolean, video: boolean, width: number, maxFps: number): void;
  };
  internals.displays = displays;
  vi.spyOn(internals, "listDisplays").mockResolvedValue(displays);
  const captures: FakeCapture[] = [];
  const capture = vi.spyOn(internals, "capture").mockImplementation(async (...args) => {
    if (wantsVideo) throw new Error("This RTC test must never open a real capture");
    const ended = deferred<void>();
    const running = { on: args[2] as CaptureEvents, end: vi.fn(() => ended.resolve(undefined)), key: vi.fn(), gone: ended.promise };
    captures.push(running);
    return captureResult ? captureResult(running) : running;
  });
  const connect = async (video = wantsVideo) => {
    const socket = new FakeSocket();
    sockets.push(socket);
    internals.stream(socket, 0, false, video, 1920, 60);
    await settle();
    return socket;
  };
  const socket = await connect();
  return { host, socket, helper, capture, captures, connect };
}

function inputCalls() { return dependencies.controls.reduce((total, control) => total + control.send.mock.calls.length, 0); }
function startCalls() { return dependencies.controls.reduce((total, control) => total + control.start.mock.calls.length, 0); }

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("LINKSHELL_SCREEN_VIDEO", "");
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  dependencies.controls.length = 0;
});

afterEach(() => {
  for (const socket of sockets.splice(0)) if (socket.readyState === socket.OPEN) socket.close();
  for (const host of hosts.splice(0)) host.stop();
  dependencies.helper = undefined;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Object.defineProperty(process, "platform", platform);
});

describe("an authenticated screen socket's retained session", () => {
  it("reconfigures display, resolution and frame-rate ceiling without another video offer", async () => {
    const { socket, helper } = await receiver();
    expect(socket.sessions("capabilities")).toHaveLength(1);
    expect(socket.sessions("capabilities")[0]).toMatchObject({ configure: true, pause: true, retainMs: 120_000 });
    const viewer = helper.offerVideo.mock.calls[0]![0];

    socket.receive(configure(1, { display: 1, width: "1280", maxFps: 30 }));
    await settle();
    socket.receive({ t: "hidden" });
    await settle();
    expect(helper.configureVideo.mock.calls.at(-1)![1]).toMatchObject({ screen: 1, paused: true });
    socket.receive({ t: "shown" });
    await settle();
    expect(helper.configureVideo.mock.calls.at(-1)![1]).toMatchObject({ screen: 1, paused: false });
    socket.receive(configure(2, { display: 1, width: "native", maxFps: 120 }));
    await settle();

    expect(helper.offerVideo).toHaveBeenCalledTimes(1);
    expect(helper.endVideo).not.toHaveBeenCalled();
    expect(helper.configureVideo.mock.calls.every(([id]) => id === viewer)).toBe(true);
    expect(socket.sessions("configured").at(-1)).toMatchObject({ requestId: 2, display: 1, width: 2560, height: 1440, maxFps: 120, paused: false });
    expect(socket.close).not.toHaveBeenCalled();
  });

  it("rejects invalid configurations before touching capture or control, and keeps the socket healthy", async () => {
    const { socket, helper } = await receiver();
    helper.configureVideo.mockClear();
    const invalid = [
      { requestId: -1 }, { requestId: 1.5 }, { requestId: Number.MAX_SAFE_INTEGER + 1 },
      { display: -1 }, { display: 999 }, { width: 639 }, { width: 3841 }, { width: "oops" },
      { maxFps: 90 }, { paused: "false" }, { paused: undefined },
    ];
    for (const [index, changes] of invalid.entries()) {
      socket.receive(configure(index + 10, changes));
      await settle();
    }

    expect(helper.configureVideo).not.toHaveBeenCalled();
    expect(helper.endVideo).not.toHaveBeenCalled();
    expect(startCalls()).toBe(0);
    expect(inputCalls()).toBe(0);
    expect(dependencies.controls.every((control) => control.stop.mock.calls.length === 0)).toBe(true);
    expect(socket.sessions("error")).toHaveLength(invalid.length);
    expect(socket.sessions("error").every((error) => /[\u3400-\u9fff]/.test(String(error.message)))).toBe(true);
    expect(socket.close).not.toHaveBeenCalled();
  });

  it("serializes helper changes, coalesces intermediate requests, and never unlocks input for an obsolete reply", async () => {
    const { socket, helper } = await receiver();
    socket.receive(configure(1));
    await settle();
    input(socket, { t: "control" });
    await settle();
    helper.configureVideo.mockClear();
    const first = deferred<Applied>();
    const last = deferred<Applied>();
    helper.configureVideo.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => last.promise);

    socket.receive(configure(2, { display: 1, width: 1280 }));
    await settle();
    socket.receive(configure(3, { display: 0, width: 1600 }));
    socket.receive(configure(4, { display: 1, width: 2560, paused: true }));
    await settle();
    expect(helper.configureVideo).toHaveBeenCalledTimes(1);
    const starts = startCalls();
    const inputs = inputCalls();
    first.resolve(applied(helper.configureVideo.mock.calls[0]![1]));
    await settle();

    expect(helper.configureVideo).toHaveBeenCalledTimes(2);
    expect(helper.configureVideo.mock.calls[1]![1]).toMatchObject({ screen: 1, maxWidth: 2560, paused: true });
    input(socket, { t: "control" });
    input(socket, { t: "text", s: "must stay blocked" });
    await settle();
    expect(startCalls()).toBe(starts);
    expect(inputCalls()).toBe(inputs);

    last.resolve(applied(helper.configureVideo.mock.calls[1]![1]));
    await settle();
    expect(socket.sessions("configured").at(-1)).toMatchObject({ requestId: 4, display: 1, width: 2560, paused: true });
    expect(socket.sessions("configured").some((message) => message.requestId === 3)).toBe(false);
    expect(helper.offerVideo).toHaveBeenCalledTimes(1);
    expect(socket.close).not.toHaveBeenCalled();
  });

  it("releases control on pause and waits for the applied resume before accepting input on the new display", async () => {
    const { socket, helper } = await receiver();
    socket.receive(configure(1));
    await settle();
    input(socket, { t: "control" });
    await settle();
    input(socket, { t: "down", b: "left" });
    const oldControl = dependencies.controls.find((control) => control.start.mock.calls.length > 0)!;
    expect(oldControl.send).toHaveBeenCalledWith(expect.objectContaining({ t: "down", b: "left" }));

    socket.receive(configure(2, { display: 1, paused: true }));
    await settle();
    expect(oldControl.stop).toHaveBeenCalledTimes(1);
    const inputs = inputCalls();
    const starts = startCalls();
    input(socket, { t: "control" });
    input(socket, { t: "text", s: "hidden" });
    expect(startCalls()).toBe(starts);
    expect(inputCalls()).toBe(inputs);

    const resumed = deferred<Applied>();
    helper.configureVideo.mockImplementationOnce(() => resumed.promise);
    socket.receive(configure(3, { display: 1 }));
    await settle();
    input(socket, { t: "control" });
    input(socket, { t: "key", k: "return" });
    expect(startCalls()).toBe(starts);
    expect(inputCalls()).toBe(inputs);
    resumed.resolve(applied(helper.configureVideo.mock.calls.at(-1)![1]));
    await settle();
    input(socket, { t: "control" });
    await settle();
    input(socket, { t: "text", s: "visible again" });

    const newControl = dependencies.controls.findLast((control) => control.start.mock.calls.length > 0)!;
    expect(newControl).not.toBe(oldControl);
    expect(newControl.start).toHaveBeenLastCalledWith(1);
    expect(newControl.send).toHaveBeenCalledWith(expect.objectContaining({ t: "text", s: "visible again" }));
    expect(helper.offerVideo).toHaveBeenCalledTimes(1);
    expect(helper.endVideo).not.toHaveBeenCalled();
  });

  it("drops delayed input from the previous display even after the new display is ready", async () => {
    const { socket, helper } = await receiver();
    socket.receive(configure(1));
    await settle();
    const previousGeneration = helper.configureVideo.mock.calls.at(-1)![1].inputGeneration;
    input(socket, { t: "control" });
    await settle();
    socket.receive(configure(2, { display: 1 }));
    await settle();
    const currentGeneration = helper.configureVideo.mock.calls.at(-1)![1].inputGeneration;
    expect(Number.isSafeInteger(currentGeneration)).toBe(true);
    expect(currentGeneration).not.toBe(previousGeneration);
    input(socket, { t: "control" });
    await settle();
    const calls = inputCalls();
    socket.receive({ t: "down", b: "left", screenGeneration: previousGeneration });
    socket.receive({ t: "text", s: "stale target", screenGeneration: previousGeneration });
    socket.receive({ t: "key", k: "return" });
    expect(inputCalls()).toBe(calls);
    input(socket, { t: "text", s: "current target" });
    expect(inputCalls()).toBe(calls + 1);
    expect(dependencies.controls.findLast((control) => control.start.mock.calls.length > 0)!.start).toHaveBeenLastCalledWith(1);
  });

  it("bounds one pause to 120 seconds even when its desired settings keep changing", async () => {
    const { socket, helper } = await receiver();
    socket.receive(configure(1, { paused: true }));
    await settle();
    await vi.advanceTimersByTimeAsync(119_000);
    socket.receive(configure(2, { paused: true, width: 1280 }));
    socket.receive({ t: "hidden" });
    await settle();
    await vi.advanceTimersByTimeAsync(999);
    expect(socket.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(helper.endVideo).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(helper.endVideo).toHaveBeenCalledTimes(1);
  });

  it("cancels the old expiry on a quick return and starts a new deadline for the next pause", async () => {
    const { socket, helper } = await receiver();
    socket.receive(configure(1, { paused: true }));
    await settle();
    await vi.advanceTimersByTimeAsync(119_000);
    socket.receive(configure(2));
    await settle();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(socket.close).not.toHaveBeenCalled();
    expect(helper.endVideo).not.toHaveBeenCalled();
    socket.receive(configure(3, { paused: true }));
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(helper.endVideo).toHaveBeenCalledTimes(1);
  });

  it("reports a configuration failure without replacing or closing a healthy video session", async () => {
    const { socket, helper } = await receiver();
    helper.configureVideo.mockRejectedValueOnce(new Error("display disappeared"));
    socket.receive(configure(1, { display: 1 }));
    await settle();
    expect(socket.sessions("error").at(-1)).toMatchObject({ requestId: 1 });
    expect(String(socket.sessions("error").at(-1)?.message)).toMatch(/[\u3400-\u9fff]/);
    expect(socket.close).not.toHaveBeenCalled();
    expect(helper.endVideo).not.toHaveBeenCalled();
    socket.receive(configure(2, { width: 1280 }));
    await settle();
    expect(socket.sessions("configured").at(-1)).toMatchObject({ requestId: 2, width: 1280 });
    expect(helper.offerVideo).toHaveBeenCalledTimes(1);
  });

  it("ignores a deferred configuration after the socket closes instead of resurrecting its session", async () => {
    const { socket, helper } = await receiver();
    const pending = deferred<Applied>();
    helper.configureVideo.mockImplementationOnce(() => pending.promise);
    socket.receive(configure(1, { display: 1 }));
    await settle();
    expect(helper.configureVideo).toHaveBeenCalledTimes(1);
    socket.close();
    const messages = socket.messages.length;
    const starts = startCalls();
    pending.resolve(applied(helper.configureVideo.mock.calls[0]![1]));
    await settle();

    expect(socket.messages).toHaveLength(messages);
    expect(startCalls()).toBe(starts);
    expect(helper.offerVideo).toHaveBeenCalledTimes(1);
    expect(helper.endVideo).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(helper.endVideo).toHaveBeenCalledTimes(1);
  });

  it("closes retained sockets immediately when the host stops", async () => {
    const { host, socket, helper } = await receiver();
    socket.receive(configure(1, { paused: true }));
    await settle();
    host.stop();
    expect(socket.readyState).not.toBe(socket.OPEN);
    expect(helper.endVideo).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(helper.endVideo).toHaveBeenCalledTimes(1);
  });

  it("leaves a watching viewer alone when a newcomer fails before taking the screen", async () => {
    const { socket, helper, connect } = await receiver();
    helper.access.mockResolvedValueOnce({ trusted: true, recording: false, app: "LinkShell", video: true, videoReconfigure: true, preview: false });
    const refused = await connect();
    expect(refused.messages.some((message) => (message as { error?: string }).error)).toBe(true);
    expect(socket.close).not.toHaveBeenCalled();
    expect(helper.endVideo).not.toHaveBeenCalled();
  });

  it("keeps a replacement viewer alive after the paused viewer's pending reply and expiry", async () => {
    const { socket, helper, connect } = await receiver();
    socket.receive(configure(1, { paused: true }));
    await settle();
    const pending = deferred<Applied>();
    helper.configureVideo.mockImplementationOnce(() => pending.promise);
    socket.receive(configure(2, { display: 1 }));
    await settle();
    const oldConfiguration = helper.configureVideo.mock.calls.at(-1)![1];
    const replacement = await connect();
    expect(socket.close).toHaveBeenCalledTimes(1);
    const oldMessages = socket.messages.length;
    pending.resolve(applied(oldConfiguration));
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(socket.messages).toHaveLength(oldMessages);
    expect(replacement.close).not.toHaveBeenCalled();
    expect(helper.offerVideo).toHaveBeenCalledTimes(2);
    expect(helper.endVideo).toHaveBeenCalledTimes(1);
    expect(helper.endVideo).toHaveBeenCalledWith(helper.offerVideo.mock.calls[0]![0]);
    expect(helper.endVideo).not.toHaveBeenCalledWith(helper.offerVideo.mock.calls[1]![0]);
  });

  it("never claims retention or in-place configuration for a legacy video helper", async () => {
    const { socket, helper } = await receiver(false);
    expect(socket.sessions("capabilities")).toHaveLength(1);
    expect(socket.sessions("capabilities")[0]).toMatchObject({ configure: false, pause: false });
    socket.receive(configure(1, { display: 1, paused: true }));
    await settle();
    expect(helper.configureVideo).not.toHaveBeenCalled();
    expect(socket.sessions("configured")).toHaveLength(0);
    expect(helper.offerVideo).toHaveBeenCalledTimes(1);
    expect(helper.endVideo).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
  });

  it("establishes initial generation in capabilities and pre-arms control when control=1 is requested", async () => {
    const helper = new FakeHelper();
    dependencies.helper = helper;
    const host = new ScreenShare(() => {});
    hosts.push(host);
    const internals = host as unknown as {
      displays: typeof displays;
      listDisplays(): Promise<typeof displays>;
      stream(socket: FakeSocket, display: number, relayed: boolean, video: boolean, width: number, maxFps: number, diagnostics?: boolean, codec?: "hevc", turn?: boolean, match?: unknown, audio?: boolean, controlInit?: boolean): void;
    };
    internals.displays = displays;
    vi.spyOn(internals, "listDisplays").mockResolvedValue(displays);

    const socket = new FakeSocket();
    sockets.push(socket);
    internals.stream(socket, 0, false, true, 1920, 60, false, undefined, false, undefined, false, true);
    await settle();

    // Capabilities advertises initial generation=1 and matching target so updated clients skip screen.configure.
    expect(socket.sessions("capabilities")[0]).toMatchObject({
      configure: true,
      pause: true,
      generation: 1,
      display: 0,
      width: 1920,
      maxFps: 60,
      paused: false,
    });
    // InputControl started immediately with zero post-capabilities `control` RTT.
    expect(startCalls()).toBe(1);

    // Input stamped with initial generation=1 is accepted immediately; mismatched generation is dropped.
    const callsBefore = inputCalls();
    socket.receive({ t: "down", b: "left", screenGeneration: 99 });
    expect(inputCalls()).toBe(callsBefore);
    socket.receive({ t: "down", b: "left", screenGeneration: 1 });
    expect(inputCalls()).toBe(callsBefore + 1);

    // Subsequent screen.configure bumps generation to 2 and drops stale generation=1.
    socket.receive(configure(1, { display: 1 }));
    await settle();
    expect(socket.sessions("configured").at(-1)?.generation).toBe(2);
    const afterReconfig = inputCalls();
    socket.receive({ t: "down", b: "left", screenGeneration: 1 });
    expect(inputCalls()).toBe(afterReconfig);
    socket.receive({ t: "down", b: "left", screenGeneration: 2 });
    expect(inputCalls()).toBe(afterReconfig + 1);
  });

  it("replays cached control status on explicit control request after control=1 pre-arm and preserves generation across legacy hidden/shown", async () => {
    const helper = new FakeHelper();
    dependencies.helper = helper;
    const host = new ScreenShare(() => {});
    hosts.push(host);
    const internals = host as unknown as {
      displays: typeof displays;
      listDisplays(): Promise<typeof displays>;
      stream(socket: FakeSocket, display: number, relayed: boolean, video: boolean, width: number, maxFps: number, diagnostics?: boolean, codec?: "hevc", turn?: boolean, match?: unknown, audio?: boolean, controlInit?: boolean): void;
    };
    internals.displays = displays;
    vi.spyOn(internals, "listDisplays").mockResolvedValue(displays);

    const socket = new FakeSocket();
    sockets.push(socket);
    internals.stream(socket, 0, false, true, 1920, 60, false, undefined, false, undefined, false, true);
    await settle();

    // Simulate pre-armed InputControl reporting untrusted Accessibility, then client sending explicit `{ t: "control" }`.
    const ctrl = dependencies.controls.at(-1)!;
    ctrl.listener?.state?.({ available: true, trusted: false, app: "LinkShell.app" });
    const countBefore = socket.messages.filter((m) => "control" in m).length;
    socket.receive({ t: "control" });
    await settle();
    const controlMessages = socket.messages.filter((m) => "control" in m);
    expect(controlMessages.length).toBe(countBefore + 1);
    expect(controlMessages.at(-1)?.control).toMatchObject({ available: true, trusted: false, app: "LinkShell.app" });

    // Legacy hidden -> shown without requestId must NOT clobber appliedGeneration = 1.
    socket.receive({ t: "hidden" });
    await settle();
    socket.receive({ t: "shown" });
    await settle();
    const callsBefore = inputCalls();
    socket.receive({ t: "down", b: "left", screenGeneration: 1 });
    expect(inputCalls()).toBe(callsBefore + 1);
  });
});

describe("a retained byte-stream fallback", () => {
  it("releases held input immediately when capture exits, before the socket close handshake finishes", async () => {
    const { socket, captures } = await receiver(true, false);
    socket.receive({ t: "control" });
    await settle();
    socket.receive({ t: "down", b: "left" });
    const control = dependencies.controls.find((entry) => entry.start.mock.calls.length > 0)!;
    expect(control.send).toHaveBeenCalledWith({ t: "down", b: "left" });
    socket.close.mockImplementation(() => { socket.readyState = 2; });

    captures[0]!.on.exit("capture ended");
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(control.stop).toHaveBeenCalledTimes(1);
    expect(captures[0]!.end).toHaveBeenCalledTimes(1);
  });

  it("stops capture and keyframe work while paused, then replaces only capture for the latest display and width", async () => {
    const { socket, helper, captures } = await receiver(true, false);
    expect(socket.sessions("capabilities")[0]).toMatchObject({ configure: true, pause: true });
    expect(captures).toHaveLength(1);
    const previous = captures[0]!;
    previous.on.frame(Buffer.from([1]), true);
    expect(socket.frames).toHaveLength(1);
    socket.receive({ t: "keyframe" });
    expect(previous.key).toHaveBeenCalledTimes(1);

    socket.receive(configure(1, { paused: true }));
    await settle();
    expect(previous.end).toHaveBeenCalledTimes(1);
    previous.on.frame(Buffer.from([2]), true);
    socket.receive({ t: "keyframe" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(socket.frames).toHaveLength(1);
    expect(previous.key).toHaveBeenCalledTimes(1);
    socket.receive(configure(2, { display: 1, width: 1280, paused: true }));
    await settle();
    expect(captures).toHaveLength(1);
    expect(socket.sessions("configured").at(-1)).toMatchObject({ requestId: 2, display: 1, width: 1280, height: 720, paused: true });

    socket.receive(configure(3, { display: 1, width: 1280 }));
    await settle();
    expect(captures).toHaveLength(2);
    const messages = socket.messages.length;
    previous.on.frame(Buffer.from([3]), true);
    previous.on.resized?.();
    previous.on.exit("obsolete capture stopped");
    expect(socket.frames).toHaveLength(1);
    expect(socket.messages).toHaveLength(messages);
    expect(socket.close).not.toHaveBeenCalled();
    captures[1]!.on.frame(Buffer.from([4]), true);
    expect(socket.frames).toHaveLength(2);
    expect(socket.sessions("configured").at(-1)).toMatchObject({ requestId: 3, display: 1, width: 1280, height: 720, paused: false });
    expect(helper.offerVideo).not.toHaveBeenCalled();
    expect(helper.endVideo).not.toHaveBeenCalled();
  });

  it.each(["pause", "close"] as const)("disposes a capture that finishes starting after %s without publishing its late callbacks", async (action) => {
    const pending = deferred<FakeCapture>();
    const { host, socket, captures } = await receiver(true, false, () => pending.promise);
    expect(captures).toHaveLength(1);
    if (action === "pause") socket.receive(configure(1, { paused: true }));
    else socket.close();
    await settle();
    const messages = socket.messages.length;
    const closes = socket.close.mock.calls.length;
    const late = captures[0]!;
    pending.resolve(late);
    await settle();

    expect(late.end).toHaveBeenCalledTimes(1);
    expect((host as unknown as { holder?: unknown }).holder).toBeUndefined();
    late.on.frame(Buffer.from([5]), true);
    late.on.resized?.();
    late.on.exit("late initial capture");
    expect(socket.frames).toHaveLength(0);
    expect(socket.messages).toHaveLength(messages);
    expect(socket.close).toHaveBeenCalledTimes(closes);
  });

  it("cannot steal the capture holder back when a new video viewer takes over during capture startup", async () => {
    const pending = deferred<FakeCapture>();
    const { host, socket, helper, captures, connect } = await receiver(true, false, () => pending.promise);
    const replacement = await connect(true);
    expect(socket.close).toHaveBeenCalledTimes(1);
    const late = captures[0]!;
    pending.resolve(late);
    await settle();
    expect(late.end).toHaveBeenCalledTimes(1);
    expect((host as unknown as { holder?: unknown }).holder).toBeUndefined();
    late.on.frame(Buffer.from([6]), true);
    late.on.exit("old capture");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(replacement.close).not.toHaveBeenCalled();
    expect(helper.offerVideo).toHaveBeenCalledTimes(1);
    expect(helper.endVideo).not.toHaveBeenCalled();
  });
});

describe("direct Rust UDP native screen transport", () => {
  async function connectNative(supportsNativeTransport: boolean, chroma?: "auto" | "444" | "420") {
    const helper = new FakeHelper();
    helper.supportsNativeTransport = supportsNativeTransport;
    dependencies.helper = helper;
    const host = new ScreenShare(() => {});
    hosts.push(host);
    const internals = host as unknown as {
      displays: typeof displays;
      listDisplays(): Promise<typeof displays>;
      stream(
        socket: FakeSocket,
        display: number,
        relayed: boolean,
        video: boolean,
        width: number | undefined,
        maxFps?: number,
        diagnostics?: boolean,
        codec?: "hevc",
        turn?: boolean,
        match?: unknown,
        audio?: boolean,
        controlInit?: boolean,
        wantsNative?: boolean,
        chroma?: "auto" | "444" | "420",
      ): void;
    };
    internals.displays = displays;
    vi.spyOn(internals, "listDisplays").mockResolvedValue(displays);
    const socket = new FakeSocket();
    sockets.push(socket);
    internals.stream(socket, 0, false, true, 1920, 120, false, "hevc", true, undefined, false, true, true, chroma);
    await settle();
    return { host, socket, helper };
  }

  it("negotiates native UDP with chroma=444, routes native.answer, and reconfigures in-band", async () => {
    const { socket, helper } = await connectNative(true, "444");
    expect(helper.offerNativeVideo).toHaveBeenCalledTimes(1);
    expect(helper.offerVideo).not.toHaveBeenCalled();
    expect(helper.offerNativeVideo.mock.calls[0]![1]).toMatchObject({ codec: "hevc", chroma: "444", maxFps: 120 });
    expect(socket.messages.some((m) => (m.native as { t?: string } | undefined)?.t === "offer")).toBe(true);

    const nativeId = helper.offerNativeVideo.mock.calls[0]![0];
    socket.receive({ t: "native.answer", answer: "{\"port\":55100}" });
    await settle();
    expect(helper.signal).toHaveBeenCalledWith(nativeId, { t: "native.answer", answer: "{\"port\":55100}" });

    socket.receive(configure(1, { display: 1, width: 2560, maxFps: 60 }));
    await settle();
    expect(helper.configureNativeVideo).toHaveBeenCalledTimes(1);
    expect(socket.sessions("configured").at(-1)).toMatchObject({ requestId: 1, display: 1, width: 2560, height: 1440, maxFps: 60 });
  });

  it("falls back seamlessly from native UDP to WebRTC on the same WebSocket on native.fallback", async () => {
    const { socket, helper } = await connectNative(true, "auto");
    expect(helper.offerNativeVideo).toHaveBeenCalledTimes(1);
    expect(helper.offerVideo).not.toHaveBeenCalled();
    // Native UDP owns input/cursor directly without spawning a redundant InputControl helper.
    expect(startCalls()).toBe(0);
    const nativeId = helper.offerNativeVideo.mock.calls[0]![0];

    socket.receive({ t: "native.fallback", reason: "native_udp_handshake_timeout" });
    await settle();

    expect(helper.endNativeVideo).toHaveBeenCalledWith(nativeId);
    expect(helper.offerVideo).toHaveBeenCalledTimes(1);
    // WebRTC fallback starts InputControl cleanly after native UDP ends and republishes capabilities.
    expect(startCalls()).toBe(1);
    expect(socket.sessions("capabilities").length).toBeGreaterThanOrEqual(2);
    expect(socket.messages.some((m) => (m.rtc as { t?: string } | undefined)?.t === "offer")).toBe(true);
    expect(socket.close).not.toHaveBeenCalled();
  });

  it("publishes WebRTC capabilities when native.fallback arrives before native offer settles", async () => {
    const helper = new FakeHelper();
    helper.supportsNativeTransport = true;
    dependencies.helper = helper;
    const host = new ScreenShare(() => {});
    hosts.push(host);
    const internals = host as unknown as {
      displays: typeof displays;
      listDisplays(): Promise<typeof displays>;
      stream: (...args: unknown[]) => void;
    };
    internals.displays = displays;
    vi.spyOn(internals, "listDisplays").mockResolvedValue(displays);
    const socket = new FakeSocket();
    sockets.push(socket);
    internals.stream(socket, 0, false, true, 1920, 60, false, undefined, true, undefined, false, true, true, "auto");
    // Request fallback immediately while nativeOpening is still in flight (before initial capabilities()).
    socket.receive({ t: "native.fallback", reason: "early_fallback" });
    await settle();
    expect(helper.offerVideo).toHaveBeenCalledTimes(1);
    expect(socket.sessions("capabilities")).toHaveLength(1);
    expect(socket.sessions("capabilities")[0]).toMatchObject({ configure: true, pause: true });
  });

  it("avoids spawning InputControl or emitting /stream cursor JSON on native UDP while publishing control trust and native mic controls", async () => {
    const helper = new FakeHelper();
    helper.supportsNativeTransport = true;
    helper.supportsMic = true;
    helper.trusted = false;
    dependencies.helper = helper;
    const host = new ScreenShare(() => {});
    hosts.push(host);
    const internals = host as unknown as {
      displays: typeof displays;
      listDisplays(): Promise<typeof displays>;
      stream(
        socket: FakeSocket,
        display: number,
        relayed: boolean,
        video: boolean,
        width: number | undefined,
        maxFps?: number,
        diagnostics?: boolean,
        codec?: "hevc",
        turn?: boolean,
        match?: unknown,
        audio?: boolean,
        controlInit?: boolean,
        wantsNative?: boolean,
        chroma?: "auto" | "444" | "420",
      ): void;
    };
    internals.displays = displays;
    vi.spyOn(internals, "listDisplays").mockResolvedValue(displays);
    const socket = new FakeSocket();
    sockets.push(socket);
    internals.stream(socket, 0, false, true, 1920, 120, false, "hevc", true, undefined, false, true, true, "444");
    await settle();

    const nativeId = helper.offerNativeVideo.mock.calls[0]![0];
    // Zero redundant InputControl helper spawned, zero /stream {cursor} JSON emitted.
    expect(startCalls()).toBe(0);
    expect(dependencies.controls).toHaveLength(0);
    expect(socket.messages.some((m) => "cursor" in m)).toBe(false);

    // Control trust state is published immediately and updated dynamically via watchStatus.
    expect(socket.messages.filter((m) => "control" in m).at(-1)?.control).toEqual({
      available: true,
      trusted: false,
      app: "LinkShell",
    });
    helper.trusted = true;
    for (const watcher of helper.statusWatchers) watcher({ trusted: true, app: "LinkShell" });
    expect(socket.messages.filter((m) => "control" in m).at(-1)?.control).toEqual({
      available: true,
      trusted: true,
      app: "LinkShell",
    });

    // After screen.configure (stopControl -> startControl), live trusted=true is published (never stale initial false!).
    socket.receive(configure(1, { display: 1, width: 2560, maxFps: 60 }));
    await settle();
    expect(startCalls()).toBe(0);
    expect(socket.messages.filter((m) => "control" in m).at(-1)?.control).toEqual({
      available: true,
      trusted: true,
      app: "LinkShell",
    });

    // Even if trust flips while paused (between stopControl and resume), resuming publishes the live status.
    socket.receive(configure(2, { display: 1, width: 2560, maxFps: 60, paused: true }));
    await settle();
    helper.trusted = false;
    for (const watcher of helper.statusWatchers) watcher({ trusted: false, app: "LinkShell" });
    helper.trusted = true;
    for (const watcher of helper.statusWatchers) watcher({ trusted: true, app: "LinkShell" });
    socket.receive(configure(3, { display: 1, width: 2560, maxFps: 60, paused: false }));
    await settle();
    expect(socket.messages.filter((m) => "control" in m).at(-1)?.control).toEqual({
      available: true,
      trusted: true,
      app: "LinkShell",
    });

    // Explicit { t: "control" } replays cached control trust without spawning InputControl.
    const controlCountBefore = socket.messages.filter((m) => "control" in m).length;
    socket.receive({ t: "control" });
    await settle();
    expect(startCalls()).toBe(0);
    expect(socket.messages.filter((m) => "control" in m)).toHaveLength(controlCountBefore + 1);
    expect(socket.messages.filter((m) => "control" in m).at(-1)?.control).toEqual({
      available: true,
      trusted: true,
      app: "LinkShell",
    });

    // Native UDP wires mic status/install/toggle cleanly instead of hardcoded UNSUPPORTED_MIC_STATUS.
    expect(helper.requestMicStatus).toHaveBeenCalledWith(nativeId);
    expect(socket.messages.some((m) => "mic" in m && (m.mic as { supported?: boolean }).supported === false)).toBe(false);

    socket.receive({ t: "mic", enabled: true, autoSwitch: false });
    socket.receive({ t: "mic.install" });
    await settle();
    expect(helper.setNativeMic).toHaveBeenCalledWith(nativeId, true, false);
    expect(helper.installMic).toHaveBeenCalledWith(nativeId);

    helper.routes.get(nativeId)?.({ t: "mic.status", v: nativeId, supported: true, installed: true, active: true, autoSwitch: false });
    expect(socket.messages.filter((m) => "mic" in m).at(-1)?.mic).toMatchObject({
      supported: true,
      installed: true,
      active: true,
      autoSwitch: false,
    });

    // Closing the socket cleans up the helper status watcher with zero leaks.
    socket.close();
    expect(helper.statusWatchers.size).toBe(0);
  });

  it("proceeds straight to WebRTC when helper does not advertise nativeTransport", async () => {
    const { socket, helper } = await connectNative(false, "444");
    expect(helper.offerNativeVideo).not.toHaveBeenCalled();
    expect(helper.offerVideo).toHaveBeenCalledTimes(1);
    expect(socket.messages.some((m) => (m.rtc as { t?: string } | undefined)?.t === "offer")).toBe(true);
    expect(socket.messages.some((m) => Boolean(m.native))).toBe(false);
  });

  it("delivers TURN turnServers and relayKbps to native.open, native.config, and mirrored native.offer when turn=1, and omits TURN when turn=0", async () => {
    const turnCreds = {
      servers: [
        { urls: ["stun:turn.example.com:3478"] },
        { urls: ["turn:turn.example.com:3478?transport=udp"], username: "1800000000:mac", credential: "tok-secret" },
      ],
      ttl: 28800,
      maxKbps: 3000,
    };
    const relaySpy = vi.fn(async () => turnCreds);
    const helper = new FakeHelper();
    helper.supportsNativeTransport = true;
    dependencies.helper = helper;
    const host = new ScreenShare(() => {}, () => ["stun:stun.cloudflare.com:3478"], relaySpy);
    hosts.push(host);
    const internals = host as unknown as {
      displays: typeof displays;
      listDisplays(): Promise<typeof displays>;
      stream(
        socket: FakeSocket,
        display: number,
        relayed: boolean,
        video: boolean,
        width: number | undefined,
        maxFps?: number,
        diagnostics?: boolean,
        codec?: "hevc",
        turn?: boolean,
        match?: unknown,
        audio?: boolean,
        controlInit?: boolean,
        wantsNative?: boolean,
        chroma?: "auto" | "444" | "420",
      ): void;
    };
    internals.displays = displays;
    vi.spyOn(internals, "listDisplays").mockResolvedValue(displays);

    const expectedServers = [...turnCreds.servers, { urls: ["stun:stun.cloudflare.com:3478"] }];
    const mobileSocket = new FakeSocket();
    sockets.push(mobileSocket);
    internals.stream(mobileSocket, 0, false, true, 1920, 60, false, "hevc", true, undefined, true, true, true, "420");
    await settle();

    expect(relaySpy).toHaveBeenCalledTimes(1);
    expect(helper.offerNativeVideo).toHaveBeenCalledTimes(1);
    expect(helper.offerNativeVideo.mock.calls[0]![1]).toMatchObject({
      codec: "hevc",
      chroma: "420",
      audio: true,
      turnServers: expectedServers,
      relayKbps: 3000,
    });
    const configMsg = mobileSocket.messages.find((m) => (m.native as { t?: string } | undefined)?.t === "config");
    const offerMsg = mobileSocket.messages.find((m) => (m.native as { t?: string } | undefined)?.t === "offer");
    expect(configMsg?.native).toEqual({
      t: "config",
      turnServers: expectedServers,
      relayKbps: 3000,
    });
    expect(offerMsg?.native).toMatchObject({
      t: "offer",
      turnServers: expectedServers,
      relayKbps: 3000,
    });
    expect(mobileSocket.messages.indexOf(configMsg!)).toBeLessThan(mobileSocket.messages.indexOf(offerMsg!));

    // When turn=0, lendRelay() is never called and no TURN credentials or relayKbps are delivered.
    const noTurnRelay = vi.fn(async () => turnCreds);
    const noTurnHelper = new FakeHelper();
    noTurnHelper.supportsNativeTransport = true;
    dependencies.helper = noTurnHelper;
    const noTurnHost = new ScreenShare(() => {}, () => ["stun:stun.cloudflare.com:3478"], noTurnRelay);
    hosts.push(noTurnHost);
    const noTurnInternals = noTurnHost as unknown as typeof internals;
    noTurnInternals.displays = displays;
    vi.spyOn(noTurnInternals, "listDisplays").mockResolvedValue(displays);

    const legacySocket = new FakeSocket();
    sockets.push(legacySocket);
    noTurnInternals.stream(legacySocket, 0, false, true, 1920, 60, false, "hevc", false, undefined, false, true, true, "420");
    await settle();

    expect(noTurnRelay).not.toHaveBeenCalled();
    expect(noTurnHelper.offerNativeVideo.mock.calls[0]![1]).toMatchObject({
      turnServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }],
    });
    expect(noTurnHelper.offerNativeVideo.mock.calls[0]![1].relayKbps).toBeUndefined();
    const legacyConfig = legacySocket.messages.find((m) => (m.native as { t?: string } | undefined)?.t === "config");
    expect(legacyConfig?.native).toEqual({
      t: "config",
      turnServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }],
    });
  });

  it("relays bidirectional native.candidate trickle messages, queues early candidates, and rejects invalid payloads", async () => {
    const helper = new FakeHelper();
    helper.supportsNativeTransport = true;
    let releaseOffer!: () => void;
    helper.offerNativeVideo = vi.fn(async (id: string, offer: Record<string, unknown>, route: (message: Record<string, unknown>) => void) => {
      helper.routes.set(id, route);
      route({ t: "native.offer", v: id, offer: "{\"port\":44100}", chroma: offer.chroma ?? "444", ltr: true });
      await new Promise<void>((resolve) => { releaseOffer = resolve; });
    });
    dependencies.helper = helper;
    const host = new ScreenShare(() => {});
    hosts.push(host);
    const internals = host as unknown as {
      displays: typeof displays;
      listDisplays(): Promise<typeof displays>;
      stream(
        socket: FakeSocket,
        display: number,
        relayed: boolean,
        video: boolean,
        width: number | undefined,
        maxFps?: number,
        diagnostics?: boolean,
        codec?: "hevc",
        turn?: boolean,
        match?: unknown,
        audio?: boolean,
        controlInit?: boolean,
        wantsNative?: boolean,
        chroma?: "auto" | "444" | "420",
      ): void;
    };
    internals.displays = displays;
    vi.spyOn(internals, "listDisplays").mockResolvedValue(displays);

    const socket = new FakeSocket();
    sockets.push(socket);
    internals.stream(socket, 0, false, true, 1920, 60, false, "hevc", true, undefined, false, true, true, "420");
    await settle();

    const nativeId = helper.offerNativeVideo.mock.calls[0]![0];
    const earlyCand = "{\"ip\":\"198.51.100.7\",\"port\":51234,\"relayed\":false}";
    const lateCand = "{\"ip\":\"203.0.113.20\",\"port\":60000,\"relayed\":true}";
    const hostCand = "{\"ip\":\"203.0.113.10\",\"port\":49152,\"relayed\":true}";

    // Viewer trickles a candidate before offerNativeVideo finishes awaiting: must be queued and flushed in order.
    socket.receive({ t: "native.candidate", candidate: earlyCand });
    expect(helper.signal).not.toHaveBeenCalled();

    releaseOffer();
    await settle();
    expect(helper.signal).toHaveBeenCalledWith(nativeId, { t: "native.candidate", candidate: earlyCand });

    // Subsequent viewer candidate forwards directly, while malformed payloads are dropped.
    socket.receive({ t: "native.candidate", candidate: lateCand });
    socket.receive({ t: "native.candidate", candidate: "" });
    socket.receive({ t: "native.candidate", candidate: "x".repeat(5000) });
    socket.receive({ t: "native.candidate", candidate: 12345 });
    await settle();
    expect(helper.signal).toHaveBeenCalledTimes(2);
    expect(helper.signal).toHaveBeenLastCalledWith(nativeId, { t: "native.candidate", candidate: lateCand });

    // Helper IPC native.candidate forwards to viewer as { native: { t: "candidate", candidate } }.
    helper.routes.get(nativeId)?.({ t: "native.candidate", v: nativeId, candidate: hostCand });
    expect(socket.messages.filter((m) => (m.native as { t?: string } | undefined)?.t === "candidate")).toEqual([
      { native: { t: "candidate", candidate: hostCand } },
    ]);
  });

  it("enforces TURN idle timeout on native.path(relayed=true) from helper or viewer, resets on activity, and disarms on direct roam-up", async () => {
    vi.stubEnv("LINKSHELL_SCREEN_IDLE_SECONDS", "180");
    const ended = (s: FakeSocket) => s.messages.some((m) => m.error === SCREEN_IDLE) && s.readyState !== s.OPEN;

    // 1. Helper reports native.path(relayed=true): forwarded to viewer and disconnects after 180s idle.
    const first = await connectNative(true, "420");
    const firstId = first.helper.offerNativeVideo.mock.calls[0]![0];
    first.helper.routes.get(firstId)?.({ t: "native.path", v: firstId, relayed: true });
    expect(first.socket.messages.at(-1)).toEqual({ native: { t: "path", relayed: true } });

    // Repeated native.candidate / native.path signaling must NOT reset idle timer.
    await vi.advanceTimersByTimeAsync(170_000);
    first.socket.receive({ t: "native.candidate", candidate: "{\"ip\":\"203.0.113.5\",\"port\":5000,\"relayed\":true}" });
    first.socket.receive({ t: "native.path", relayed: true });
    expect(ended(first.socket)).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ended(first.socket)).toBe(true);
    expect(first.helper.endNativeVideo).toHaveBeenCalledWith(firstId);

    // 2. Viewer reports native.path(relayed=true): native.activity and viewer activity keep it alive; relayed=false disarms.
    const second = await connectNative(true, "420");
    const secondId = second.helper.offerNativeVideo.mock.calls[0]![0];
    second.socket.receive({ t: "native.path", relayed: true });
    for (let minute = 0; minute < 5; minute++) {
      await vi.advanceTimersByTimeAsync(60_000);
      if (minute % 2 === 0) second.helper.routes.get(secondId)?.({ t: "native.activity", v: secondId });
      else second.socket.receive({ t: "activity" });
    }
    expect(ended(second.socket)).toBe(false);

    second.socket.receive({ t: "native.path", relayed: false });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(ended(second.socket)).toBe(false);

    // 3. Asymmetric TURN (helper relayed=true, viewer relayed=false): idle timer MUST stay armed until BOTH sides are direct!
    const asymHelper = await connectNative(true, "420");
    const asymHelperId = asymHelper.helper.offerNativeVideo.mock.calls[0]![0];
    asymHelper.helper.routes.get(asymHelperId)?.({ t: "native.path", v: asymHelperId, relayed: true });
    asymHelper.socket.receive({ t: "native.path", relayed: false });
    await vi.advanceTimersByTimeAsync(170_000);
    expect(ended(asymHelper.socket)).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ended(asymHelper.socket)).toBe(true);
    expect(asymHelper.helper.endNativeVideo).toHaveBeenCalledWith(asymHelperId);

    // 4. Opposite asymmetric TURN (viewer relayed=true, helper relayed=false): stays armed, does NOT echo viewer's path back, disarms once viewer also roams direct.
    const asymViewer = await connectNative(true, "420");
    const asymViewerId = asymViewer.helper.offerNativeVideo.mock.calls[0]![0];
    const pathMsgsBefore = asymViewer.socket.messages.filter((m) => (m.native as { t?: string } | undefined)?.t === "path").length;
    asymViewer.socket.receive({ t: "native.path", relayed: true });
    expect(asymViewer.socket.messages.filter((m) => (m.native as { t?: string } | undefined)?.t === "path")).toHaveLength(pathMsgsBefore);
    asymViewer.helper.routes.get(asymViewerId)?.({ t: "native.path", v: asymViewerId, relayed: false });
    expect(asymViewer.socket.messages.filter((m) => (m.native as { t?: string } | undefined)?.t === "path").at(-1)).toEqual({
      native: { t: "path", relayed: false },
    });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ended(asymViewer.socket)).toBe(false);
    // Disarms cleanly once both sides report direct (viewer roams up to false while helper is already false).
    asymViewer.socket.receive({ t: "native.path", relayed: false });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(ended(asymViewer.socket)).toBe(false);

    // If viewer stays relayed while helper is direct and no activity happens, idle timeout still fires at 180s.
    const asymViewerIdle = await connectNative(true, "420");
    const asymViewerIdleId = asymViewerIdle.helper.offerNativeVideo.mock.calls[0]![0];
    asymViewerIdle.socket.receive({ t: "native.path", relayed: true });
    asymViewerIdle.helper.routes.get(asymViewerIdleId)?.({ t: "native.path", v: asymViewerIdleId, relayed: false });
    await vi.advanceTimersByTimeAsync(190_000);
    expect(ended(asymViewerIdle.socket)).toBe(true);
  });

  it("emits native.off on unsupported platforms like Linux so transport=native viewers fall back cleanly", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    const host = new ScreenShare(() => {});
    hosts.push(host);
    const internals = host as unknown as {
      displays: typeof displays;
      listDisplays(): Promise<typeof displays>;
      capture(...args: unknown[]): Promise<unknown>;
      stream(
        socket: FakeSocket,
        display: number,
        relayed: boolean,
        video: boolean,
        width: number | undefined,
        maxFps?: number,
        diagnostics?: boolean,
        codec?: "hevc",
        turn?: boolean,
        match?: unknown,
        audio?: boolean,
        controlInit?: boolean,
        wantsNative?: boolean,
        chroma?: "auto" | "444" | "420",
      ): void;
    };
    internals.displays = displays;
    vi.spyOn(internals, "listDisplays").mockResolvedValue(displays);
    vi.spyOn(internals, "capture").mockResolvedValue({
      on: { frame() {}, exit() {} },
      end: vi.fn(),
      key: vi.fn(),
      gone: Promise.resolve(),
    });

    const socket = new FakeSocket();
    sockets.push(socket);
    internals.stream(socket, 0, false, true, 1920, 60, false, "hevc", true, undefined, false, true, true, "420");
    await settle();

    expect(socket.messages).toContainEqual({ rtc: { t: "off", reason: "rtc_unsupported_fallback" } });
    expect(socket.messages).toContainEqual({ native: { t: "off", reason: "native_unavailable" } });
  });
});

describe("mobile WAN TURN timeout, DirectPeer ICE gather grace, and browser mic script", () => {
  it("keeps cold TURN credential fetch alive past 350ms up to 1500ms so cellular/symmetric-NAT users keep TURN", async () => {
    const helper = new FakeHelper();
    dependencies.helper = helper;
    const turnCreds = {
      servers: [{ urls: ["turn:turn.example.com:3478?transport=udp"], username: "u", credential: "p" }],
      ttl: 3600,
      maxKbps: 3000,
    };
    let resolveRelay!: (value: typeof turnCreds) => void;
    const host = new ScreenShare(
      () => {},
      () => ["stun:stun.cloudflare.com:3478"],
      () => new Promise((resolve) => { resolveRelay = resolve; }),
    );
    hosts.push(host);
    const internals = host as unknown as {
      displays: typeof displays;
      listDisplays(): Promise<typeof displays>;
      stream(socket: FakeSocket, display: number, relayed: boolean, video: boolean, width: number, maxFps: number, diagnostics: boolean, codec: undefined, turn: boolean): void;
    };
    internals.displays = displays;
    vi.spyOn(internals, "listDisplays").mockResolvedValue(displays);

    const socket = new FakeSocket();
    sockets.push(socket);
    internals.stream(socket, 0, false, true, 1920, 60, false, undefined, true);
    await settle();

    // At 900ms (well past the regressed 350ms cutoff), offerVideo must still be waiting for TURN.
    await vi.advanceTimersByTimeAsync(900);
    await settle();
    expect(helper.offerVideo).not.toHaveBeenCalled();

    // Resolving TURN at 900ms delivers full TURN servers and relayKbps to offerVideo.
    resolveRelay(turnCreds);
    await settle();
    expect(helper.offerVideo).toHaveBeenCalledTimes(1);
    expect(helper.offerVideo.mock.calls[0]![1]).toMatchObject({
      relayKbps: 3000,
      iceServers: [...turnCreds.servers, { urls: ["stun:stun.cloudflare.com:3478"] }],
    });
  });

  it("waits 1200ms after host candidate (2500ms hard cap) when STUN servers are configured so WAN srflx is not truncated", async () => {
    let candHandler: ((c: { candidate: string } | null) => void) | undefined;
    const setRemoteSpy = vi.spyOn(RTCPeerConnection.prototype, "setRemoteDescription").mockResolvedValue(undefined);
    const createAnswerSpy = vi.spyOn(RTCPeerConnection.prototype, "createAnswer").mockResolvedValue({ type: "answer", sdp: "v=0\r\n" } as never);
    const setLocalSpy = vi.spyOn(RTCPeerConnection.prototype, "setLocalDescription").mockImplementation(async function (this: RTCPeerConnection) {
      Object.defineProperty(this, "localDescription", { configurable: true, value: { type: "answer", sdp: "v=0\r\na=wan-answer\r\n" } });
      Object.defineProperty(this, "iceGatheringState", { configurable: true, value: "gathering" });
      vi.spyOn(this.iceGatheringStateChange, "subscribe").mockReturnValue({ unSubscribe: () => {} } as never);
      vi.spyOn(this.onIceCandidate, "subscribe").mockImplementation((fn) => {
        candHandler = fn as (c: { candidate: string } | null) => void;
        return { unSubscribe: () => {} } as never;
      });
    });

    try {
      const peer = new DirectPeer(["stun:stun.example.com:3478"], () => {});
      let settled = false;
      const answering = peer.answer("v=0\r\n").then((sdp) => {
        settled = true;
        return sdp;
      });
      await settle();

      candHandler?.({ candidate: "candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host" });
      // Must NOT truncate WAN STUN gathering at 650ms or 1150ms.
      await vi.advanceTimersByTimeAsync(1150);
      expect(settled).toBe(false);

      // Late srflx arriving at 1150ms settles cleanly within 50ms.
      candHandler?.({ candidate: "candidate:2 1 udp 1686052607 203.0.113.5 50001 typ srflx raddr 192.168.1.5 rport 50000" });
      await vi.advanceTimersByTimeAsync(45);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(10);
      expect(settled).toBe(true);
      await expect(answering).resolves.toContain("a=wan-answer");
      peer.close();

      // With zero candidates at all, hard timeout stays 2500ms (does not fire at 1500ms).
      const stalledPeer = new DirectPeer(["stun:unreachable.invalid:3478"], () => {});
      let stalledSettled = false;
      const stalledAnswer = stalledPeer.answer("v=0\r\n").then((sdp) => {
        stalledSettled = true;
        return sdp;
      });
      await settle();
      await vi.advanceTimersByTimeAsync(2450);
      expect(stalledSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(60);
      expect(stalledSettled).toBe(true);
      await expect(stalledAnswer).resolves.toContain("a=wan-answer");
      stalledPeer.close();
    } finally {
      setRemoteSpy.mockRestore();
      createAnswerSpy.mockRestore();
      setLocalSpy.mockRestore();
    }
  });

  it("constructs AudioContext before getUserMedia, keeps micSeq monotonic, and uses 0.005/400ms hands-free VAD in viewer audio-script", () => {
    const html = viewerPage("darwin", "zh");
    const startFnIdx = html.indexOf("async function startBrowserMicCapture()");
    expect(startFnIdx).toBeGreaterThan(-1);
    const endFnIdx = html.indexOf("function stopBrowserMicCapture()", startFnIdx);
    const startFn = html.slice(startFnIdx, endFnIdx);

    const ctxCreateIdx = startFn.indexOf("new Ctor(");
    const gumIdx = startFn.indexOf("await navigator.mediaDevices.getUserMedia(");
    expect(ctxCreateIdx).toBeGreaterThan(-1);
    expect(gumIdx).toBeGreaterThan(ctxCreateIdx);
    // Re-entrant starts close any prior in-flight micCtx before creating a new one,
    // and unconditionally close createdCtx on abort/rejection to prevent AudioContext leaks.
    const closePriorIdx = startFn.indexOf("if (micCtx) {");
    expect(closePriorIdx).toBeGreaterThan(-1);
    expect(closePriorIdx).toBeLessThan(ctxCreateIdx);
    expect(startFn.match(/try \{ createdCtx\.close\(\); \} catch \{\}/g)?.length).toBeGreaterThanOrEqual(2);
    expect(startFn).not.toContain("micSeq = 0");
    expect(startFn).not.toContain("micTimestampMs = 0");
    expect(startFn).toContain("rms >= 0.005");
    expect(startFn).toContain("now + 400");
  });
});
