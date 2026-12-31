import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  sessions: [] as FakeVideo[],
  controls: [] as FakeControl[],
  nativeEngine: undefined as FakeWindowsMediaEngine | undefined,
}));
const displays = [{ screen: 0, name: "Windows", w: 1920, h: 1080, main: true }];

vi.mock("../src/windows-media.js", async original => ({
  ...await original<typeof import("../src/windows-media.js")>(),
  windowsMediaEngine: () => state.nativeEngine,
  closeWindowsMediaEngine: vi.fn(),
}));
vi.mock("../src/windows-screen.js", async original => ({
  ...await original<typeof import("../src/windows-screen.js")>(),
  windowsDisplays: async () => [{ screen: 0, name: "Windows", w: 1920, h: 1080, main: true }],
}));
vi.mock("../src/windows-video.js", () => ({
  windowsMedia: () => "ffmpeg.exe",
  WindowsVideoSession: class {
    id = `windows-${state.sessions.length}`;
    end = vi.fn();
    pause = vi.fn();
    signal = vi.fn();
    offer = vi.fn(async () => {});
    constructor(_request: unknown, readonly events: { input(message: unknown): void }) { state.sessions.push(this); }
  },
}));
vi.mock("../src/input.js", async original => ({
  ...await original<typeof import("../src/input.js")>(),
  closeInputApp: vi.fn(),
  InputControl: class {
    start = vi.fn(async () => {});
    stop = vi.fn();
    send = vi.fn();
    constructor() { state.controls.push(this); }
  },
}));

import { ScreenShare } from "../src/screen.js";
import { SCREEN_IDLE } from "../src/screen-viewer.js";

type FakeWindowsMediaEngine = {
  routes: Map<string, (message: Record<string, unknown>) => void>;
  status: ReturnType<typeof vi.fn>;
  displays: ReturnType<typeof vi.fn>;
  offerNativeVideo: ReturnType<typeof vi.fn>;
  configureNativeVideo: ReturnType<typeof vi.fn>;
  setNativeAudio: ReturnType<typeof vi.fn>;
  offerVideo?: ReturnType<typeof vi.fn>;
  configureVideo?: ReturnType<typeof vi.fn>;
  setAudio?: ReturnType<typeof vi.fn>;
  sendVideoInput?: ReturnType<typeof vi.fn>;
  endVideo?: ReturnType<typeof vi.fn>;
  signal: ReturnType<typeof vi.fn>;
  endNativeVideo: ReturnType<typeof vi.fn>;
};
type FakeVideo = { id: string; end: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; events: { input(message: unknown): void } };
type FakeControl = { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn> };
class Socket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  send = vi.fn();
  close = vi.fn(() => { if (this.readyState === 1) { this.readyState = 3; this.emit("close"); } });
  receive(message: object) { this.emit("message", Buffer.from(JSON.stringify(message)), false); }
}
async function settle() { for (let i = 0; i < 30; i++) await Promise.resolve(); }
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
let host: ScreenShare;
let internals: {
  displays: { screen: number; index: number; name: string; w: number; h: number }[];
  holder?: { gone: Promise<void>; end(): void; on: { exit(): void } };
  video?: { id: string };
  stream(
    socket: Socket,
    display: number,
    relayed: boolean,
    video: boolean,
    width: number,
    fps: number,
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
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("LINKSHELL_SCREEN_VIDEO", "");
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  state.sessions.length = state.controls.length = 0;
  state.nativeEngine = undefined;
  host = new ScreenShare(() => {});
  internals = host as unknown as typeof internals;
  internals.displays = displays.map(display => ({ ...display, index: display.screen }));
});
afterEach(() => {
  host.stop();
  state.nativeEngine = undefined;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  Object.defineProperty(process, "platform", platform);
});
async function connect() {
  const socket = new Socket();
  internals.stream(socket, 0, false, true, 1920, 60);
  await settle();
  return socket;
}

describe("Windows screen session integration", () => {
  it("does not let an older takeover replace the latest viewer while a JPEG capture exits", async () => {
    let released!: () => void;
    internals.holder = { gone: new Promise(resolve => { released = resolve; }), end: vi.fn(), on: { exit: vi.fn() } };
    const older = await connect();
    expect(state.sessions).toHaveLength(0);
    const latest = await connect();
    expect(older.readyState).toBe(3);
    expect(state.sessions).toHaveLength(1);
    released();
    await settle();
    expect(state.sessions).toHaveLength(1);
    expect(state.sessions[0]!.end).not.toHaveBeenCalled();
    expect(internals.video?.id).toBe(state.sessions[0]!.id);
    expect(latest.readyState).toBe(1);
  });

  it("pauses and resumes its video track without advertising target configuration", async () => {
    const socket = await connect();
    expect(socket.send.mock.calls.some(([text]) => typeof text === "string" && text.includes('"configure":false,"pause":true'))).toBe(true);
    socket.receive({ t: "hidden" });
    await settle();
    expect(state.sessions[0]!.pause).toHaveBeenLastCalledWith(true);
    state.sessions[0]!.events.input({ t: "down", b: "left" });
    await settle();
    expect(state.controls).toHaveLength(0);
    socket.receive({ t: "shown" });
    await settle();
    expect(state.sessions[0]!.pause).toHaveBeenLastCalledWith(false);
    state.sessions[0]!.events.input({ t: "down", b: "left" });
    await settle();
    expect(state.controls[0]!.send).toHaveBeenCalledWith({ t: "down", b: "left" });
    expect(state.sessions[0]!.end).not.toHaveBeenCalled();
    expect(socket.readyState).toBe(1);
  });

  it("delivers TURN credentials, bidirectional trickle candidates, and TURN idle timeout on Windows native UDP", async () => {
    const routes = new Map<string, (message: Record<string, unknown>) => void>();
    const nativeEngine: FakeWindowsMediaEngine = {
      routes,
      status: vi.fn(async () => ({
        recording: true,
        trusted: true,
        app: "LinkShell",
        video: true,
        videoReconfigure: true,
        nativeTransport: true,
        keys: true,
        hevc: true,
        hwH264: true,
      })),
      displays: vi.fn(async () => displays),
      offerNativeVideo: vi.fn(async (id: string, _offer: Record<string, unknown>, route: (msg: Record<string, unknown>) => void) => {
        routes.set(id, route);
        route({ t: "native.offer", v: id, offer: "{\"port\":44300}" });
      }),
      configureNativeVideo: vi.fn(),
      setNativeAudio: vi.fn(),
      signal: vi.fn(),
      endNativeVideo: vi.fn((id: string) => { routes.delete(id); }),
    };
    state.nativeEngine = nativeEngine;

    vi.stubEnv("LINKSHELL_SCREEN_IDLE_SECONDS", "180");
    const turnCreds = {
      servers: [
        { urls: ["stun:turn.example.com:3478"] },
        { urls: ["turn:turn.example.com:3478?transport=udp"], username: "1800000000:win", credential: "win-secret" },
      ],
      ttl: 28800,
      maxKbps: 2800,
    };
    const turnHost = new ScreenShare(
      () => {},
      () => ["stun:stun.cloudflare.com:3478"],
      () => Promise.resolve(turnCreds),
    );
    const turnInternals = turnHost as unknown as typeof internals;
    turnInternals.displays = displays.map(display => ({ ...display, index: display.screen }));

    try {
      const socket = new Socket();
      turnInternals.stream(socket, 0, false, true, 1920, 60, false, "hevc", true, undefined, true, true, true, "420");
      await settle();

      const expectedServers = [...turnCreds.servers, { urls: ["stun:stun.cloudflare.com:3478"] }];
      expect(nativeEngine.offerNativeVideo).toHaveBeenCalledTimes(1);
      const nativeId = nativeEngine.offerNativeVideo.mock.calls[0]![0] as string;
      expect(nativeEngine.offerNativeVideo.mock.calls[0]![1]).toMatchObject({
        codec: "hevc",
        chroma: "420",
        audio: true,
        turnServers: expectedServers,
        relayKbps: 2800,
      });

      const sent = socket.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>);
      expect(sent).toContainEqual({ native: { t: "config", turnServers: expectedServers, relayKbps: 2800 } });
      expect(sent.find((m) => (m.native as { t?: string } | undefined)?.t === "offer")?.native).toMatchObject({
        t: "offer",
        offer: "{\"port\":44300}",
        turnServers: expectedServers,
        relayKbps: 2800,
      });

      // Bidirectional trickle candidates
      const hostCand = "{\"ip\":\"203.0.113.11\",\"port\":49200,\"relayed\":true}";
      const peerCand = "{\"ip\":\"198.51.100.8\",\"port\":51300,\"relayed\":false}";
      routes.get(nativeId)?.({ t: "native.candidate", v: nativeId, candidate: hostCand });
      socket.receive({ t: "native.candidate", candidate: peerCand });
      await settle();

      const afterCand = socket.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>);
      expect(afterCand).toContainEqual({ native: { t: "candidate", candidate: hostCand } });
      expect(nativeEngine.signal).toHaveBeenCalledWith(nativeId, { t: "native.candidate", candidate: peerCand });

      // Helper native.path(relayed=true) forwards to viewer and enforces 180s idle disconnect
      routes.get(nativeId)?.({ t: "native.path", v: nativeId, relayed: true });
      const afterPath = socket.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>);
      expect(afterPath).toContainEqual({ native: { t: "path", relayed: true } });

      await vi.advanceTimersByTimeAsync(190_000);
      const finalSent = socket.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>);
      expect(finalSent).toContainEqual({ error: SCREEN_IDLE });
      expect(socket.readyState).toBe(3);
      expect(nativeEngine.endNativeVideo).toHaveBeenCalledWith(nativeId);
    } finally {
      turnHost.stop();
    }
  });

  it("handles LinkShell.Media.exe WebRTC control directly without spawning InputControl and forwards elevated UIPI hints", async () => {
    const routes = new Map<string, (message: Record<string, unknown>) => void>();
    const nativeEngine: FakeWindowsMediaEngine = {
      routes,
      status: vi.fn(async () => ({
        recording: true,
        trusted: true,
        app: "LinkShell",
        video: true,
        videoReconfigure: true,
        nativeTransport: true,
        keys: true,
        hevc: true,
        hwH264: true,
      })),
      displays: vi.fn(async () => displays),
      offerNativeVideo: vi.fn(),
      configureNativeVideo: vi.fn(),
      setNativeAudio: vi.fn(),
      offerVideo: vi.fn(async (id: string, _offer: Record<string, unknown>, route: (msg: Record<string, unknown>) => void) => {
        routes.set(id, route);
        route({ t: "rtc.offer", v: id, sdp: "v=0" });
      }),
      configureVideo: vi.fn(),
      setAudio: vi.fn(),
      sendVideoInput: vi.fn(),
      endVideo: vi.fn((id: string) => { routes.delete(id); }),
      signal: vi.fn(),
      endNativeVideo: vi.fn(),
    };
    state.nativeEngine = nativeEngine;

    const socket = new Socket();
    // Connect via WebRTC (`wantsNative = false`) with `controlInit = true`.
    internals.stream(socket, 0, false, true, 1920, 60, false, undefined, true, undefined, false, true, false);
    await settle();

    expect(nativeEngine.offerVideo).toHaveBeenCalledTimes(1);
    expect(state.controls).toHaveLength(0);
    const sent = socket.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>);
    expect(sent).toContainEqual({ control: { available: true, trusted: true, app: "LinkShell" } });

    // WebSocket fallback input routes through LinkShell.Media.exe (`sendVideoInput`), never InputControl.
    socket.receive({ t: "down", b: "left" });
    await settle();
    const videoId = nativeEngine.offerVideo!.mock.calls[0]![0] as string;
    expect(nativeEngine.sendVideoInput).toHaveBeenCalledWith(videoId, { t: "down", b: "left" });
    expect(state.controls).toHaveLength(0);

    // Elevated-window UIPI hint from LinkShell.Media.exe forwards as `{ notice }` to the viewer.
    routes.get(videoId)?.({
      t: "control.hint",
      v: videoId,
      code: "windows_elevated_window",
      message: "当前窗口以管理员权限运行，Windows 阻止了远程点击。",
    });
    const afterHint = socket.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>);
    expect(afterHint).toContainEqual({ notice: "当前窗口以管理员权限运行，Windows 阻止了远程点击。" });
  });
});
