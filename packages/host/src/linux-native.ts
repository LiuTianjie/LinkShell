import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { inputEvent, InputControl, type ControlState, type NativeVideoOffer, type VideoConfiguration, type VideoConfigured, type VideoSignal } from "./input.js";
import { needsMutterScreenCast, openMutterScreenCast, type MutterScreenCast } from "./linux-mutter.js";
import { probeLinuxScreen, type LinuxDisplayInfo, type LinuxScreenDiagnostics } from "./linux-screen.js";
import { linuxVideoCommand } from "./linux-video.js";
import { fallbackSize } from "./screen-session.js";
import { windowsVideoProfile } from "./windows-video.js";

type Route = (message: Record<string, unknown>) => void;

/** What the screen needs of the program that sends it over the direct UDP transport, on any system. */
export interface NativeVideoEngine {
  status(): Promise<{ video: boolean; nativeTransport?: boolean; videoReconfigure?: boolean; keys?: boolean }>;
  offerNativeVideo(id: string, offer: NativeVideoOffer, route: Route): Promise<void>;
  configureNativeVideo(id: string, configuration: VideoConfiguration): Promise<VideoConfigured>;
  setNativeAudio(id: string, enabled: boolean): void;
  endNativeVideo(id: string): void;
  signal(id: string, signal: VideoSignal): void;
}

/**
 * The sender for the direct UDP transport (`apps/linux/screen`). It is not part of the npm
 * package yet: a computer has it once it was built and put here, or named in the environment.
 */
export function linuxScreenHelper(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (process.platform !== "linux" || env.LINKSHELL_NATIVE_TRANSPORT === "off") return undefined;
  const file = env.LINKSHELL_LINUX_SCREEN_HELPER || join(env.LINKSHELL_HOME || join(homedir(), ".linkshell"), "bin", "linkshell-screen");
  try {
    accessSync(file, constants.X_OK);
    return file;
  } catch {
    return undefined;
  }
}

/** The transport's own STUN and TURN settings, from servers in the shape WebRTC takes. */
export function nativeIceSettings(servers: NativeVideoOffer["turnServers"]): { stunServers?: string; turnServers?: string } {
  const stun: string[] = [];
  let relay = false;
  for (const server of servers ?? []) {
    for (const raw of server.urls) {
      const url = raw.trim();
      const [address = "", query = ""] = url.slice(5).split("?");
      // The transport is UDP: a server reached over TCP or TLS is of no use to it.
      if (/transport=tcp/i.test(query) || !address) continue;
      if (/^stun:/i.test(url) && !address.includes(",") && !stun.some(known => known.toLowerCase() === address.toLowerCase())) stun.push(address);
      else if (/^turn:/i.test(url) && server.username && server.credential) relay = true;
    }
  }
  return {
    ...(stun.length ? { stunServers: stun.join(",") } : {}),
    ...(relay ? { turnServers: JSON.stringify(servers) } : {}),
  };
}

/** This computer's addresses a viewer might reach it at: the ones the offer names. */
export function localCandidateIps(interfaces = networkInterfaces()): string {
  const found: string[] = [];
  for (const addresses of Object.values(interfaces)) {
    for (const address of addresses ?? []) {
      if (address.internal || address.address.toLowerCase().startsWith("fe80:")) continue;
      // IPv4 first: it is what a LAN and most NATs use.
      if (address.family === "IPv4") found.unshift(address.address);
      else found.push(address.address);
    }
  }
  return found.slice(0, 10).join(",") || "127.0.0.1";
}

interface CaptureSpec { command: string; args: string[]; width: number; height: number; fps: number; bitrate: number }

interface Session {
  child: ChildProcess;
  route: Route;
  screen: number;
  display?: LinuxDisplayInfo;
  diag: LinuxScreenDiagnostics;
  env: NodeJS.ProcessEnv;
  cast?: MutterScreenCast;
  maxWidth?: number;
  maxFps?: number;
  /** The most the picture may ask of the path at this size; the helper asks for less when it carries less. */
  ceiling: number;
  capture: CaptureSpec;
  paused: boolean;
  connected: boolean;
  control?: InputControl;
  configuring: Map<number, { resolve(): void; reject(error: Error): void }>;
}

export interface LinuxNativeDeps {
  spawn?: typeof spawn;
  probe?: () => Promise<LinuxScreenDiagnostics>;
  openCast?: () => Promise<MutterScreenCast | undefined>;
  ips?: () => string;
  env?: NodeJS.ProcessEnv;
}

/** One sender process a viewer: it holds the transport, this holds its capture's settings and posts its input. */
export class LinuxNativeEngine implements NativeVideoEngine {
  private readonly sessions = new Map<string, Session>();

  constructor(
    private readonly helper: string,
    private readonly displays: () => LinuxDisplayInfo[],
    private readonly log: (message: string) => void,
    private readonly deps: LinuxNativeDeps = {},
  ) {}

  async status() {
    return { video: true, nativeTransport: true, videoReconfigure: true };
  }

  private spec(session: Pick<Session, "diag" | "display" | "env" | "screen" | "maxWidth" | "maxFps">, bitrate?: number): { capture: CaptureSpec; ceiling: number } | undefined {
    const display = session.display;
    const widest = display?.w ? Math.min(session.maxWidth ?? display.w, display.w) : session.maxWidth;
    const profile = windowsVideoProfile(0, { maxWidth: widest, maxFps: Math.min(60, session.maxFps ?? 60) });
    const rate = Math.max(600_000, Math.min(profile.bitrate, Math.round(bitrate ?? profile.bitrate)));
    const command = linuxVideoCommand(session.diag, { screen: session.screen, width: profile.width, fps: profile.fps, bitrate: rate, baseline: false }, display, session.env);
    if (!command) return undefined;
    const size = display?.w && display.h
      ? fallbackSize(display, { ...profile, ceiling: profile.bitrate })
      : { width: profile.width, height: Math.round(profile.width * 9 / 32) * 2 };
    return { capture: { ...command, ...size, fps: profile.fps, bitrate: rate }, ceiling: profile.bitrate };
  }

  async offerNativeVideo(id: string, offer: NativeVideoOffer, route: Route): Promise<void> {
    const env = this.deps.env ?? process.env;
    const diag = await (this.deps.probe ?? probeLinuxScreen)();
    const display = this.displays().find(d => d.screen === offer.screen) ?? this.displays()[0];
    const base = { diag, display, env, screen: offer.screen, maxWidth: offer.maxWidth, maxFps: offer.maxFps };
    if (!this.spec(base)) throw new Error("this capture cannot feed the direct transport");
    const cast = needsMutterScreenCast(diag.captureBackend, env) ? await (this.deps.openCast ?? openMutterScreenCast)() : undefined;
    const captureEnv = cast ? { ...env, LINKSHELL_PIPEWIRE_NODE: cast.node } : env;
    const { capture, ceiling } = this.spec({ ...base, env: captureEnv })!;
    const child = (this.deps.spawn ?? spawn)(this.helper, [], { stdio: ["pipe", "pipe", "pipe"] });
    const session: Session = { ...base, env: captureEnv, child, route, cast, capture, ceiling, paused: false, connected: false, configuring: new Map() };
    this.sessions.set(id, session);
    child.stdin?.on("error", () => {});
    child.stderr?.on("data", (chunk: Buffer) => this.log(`[screen] Linux native sender: ${chunk.toString().trim().slice(0, 400)}`));
    child.on("error", error => this.gone(id, session, error.message));
    child.on("exit", () => this.gone(id, session));
    createInterface({ input: child.stdout! }).on("line", (line) => {
      if (this.sessions.get(id) !== session || line.length > 100_000) return;
      let message: Record<string, unknown>;
      try { message = JSON.parse(line) as Record<string, unknown>; } catch { return; }
      this.said(id, session, message);
    });
    this.write(session, {
      t: "native.open",
      ips: (this.deps.ips ?? localCandidateIps)(),
      ...nativeIceSettings(offer.turnServers),
      ...(offer.relayKbps ? { relayKbps: offer.relayKbps } : {}),
      capture,
    });
  }

  private said(id: string, session: Session, message: Record<string, unknown>): void {
    const kind = String(message.t);
    if (kind === "native.input") {
      this.post(session, message.event);
    } else if (kind === "native.configured") {
      session.configuring.get(Number(message.requestId))?.resolve();
    } else if (kind === "native.bitrate") {
      // The path carries less (or again more) than the encoder makes: a new capture at that rate.
      const next = this.spec(session, Number(message.bps));
      if (!next || session.paused || Math.abs(next.capture.bitrate - session.capture.bitrate) < session.capture.bitrate * 0.1) return;
      session.capture = next.capture;
      this.log(`[screen] Linux native video bit rate: ${Math.round(next.capture.bitrate / 1000)} kbps`);
      this.write(session, { t: "native.capture", capture: next.capture });
    } else if (kind === "native.capture.exit") {
      this.log(`[screen] Linux native capture ended: ${String(message.message ?? "").slice(0, 600)}`);
      session.route({ t: "native.state", state: session.connected ? "disconnected" : "failed", reason: "capture_failed" });
    } else {
      if (kind === "native.state" && message.state === "connected") session.connected = true;
      session.route(message);
    }
  }

  /** The viewer's input, checked like any other and posted by the host's own input control. */
  private post(session: Session, event: unknown): void {
    const control = session.control;
    if (!control || session.paused || !event || typeof event !== "object") return;
    const raw = event as { t?: unknown; x?: unknown; y?: unknown };
    if (raw.t === "releaseAll") {
      control.send({ t: "up", b: "left" });
      control.send({ t: "up", b: "right" });
      return;
    }
    // A press may say where it is: the pointer goes there first.
    if ((raw.t === "down" || raw.t === "up") && typeof raw.x === "number" && typeof raw.y === "number") {
      const move = inputEvent.safeParse({ t: "move", x: raw.x, y: raw.y });
      if (move.success) control.send(move.data);
    }
    const parsed = inputEvent.safeParse(event);
    if (parsed.success && parsed.data.t !== "prompt") control.send(parsed.data);
  }

  /** Control starts when the viewer asks for it, as on the other paths. */
  watchControl(id: string, listener: (state: ControlState) => void): () => void {
    const session = this.sessions.get(id);
    if (!session) return () => {};
    const control = new InputControl({ state: listener, cursor: () => {} }, this.log);
    session.control?.stop();
    session.control = control;
    void control.start(session.screen);
    return () => {
      control.stop();
      if (session.control === control) session.control = undefined;
    };
  }

  async configureNativeVideo(id: string, configuration: VideoConfiguration): Promise<VideoConfigured> {
    const session = this.sessions.get(id);
    if (!session) throw new Error("屏幕连接已断开");
    const display = this.displays().find(d => d.screen === configuration.screen);
    if (!display) throw new Error("所选屏幕不可用");
    const before = session.capture;
    const resumed = session.paused && !configuration.paused;
    session.screen = configuration.screen;
    session.display = display;
    session.maxWidth = configuration.maxWidth;
    session.maxFps = configuration.maxFps;
    session.paused = configuration.paused;
    const next = this.spec(session);
    if (!next) throw new Error("屏幕捕获失败");
    const changed = next.capture.width !== before.width || next.capture.height !== before.height || next.capture.fps !== before.fps;
    // The same picture keeps the bit rate the path settled on.
    if (changed) { session.capture = next.capture; session.ceiling = next.ceiling; }
    const acknowledged = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { session.configuring.delete(configuration.requestId); reject(new Error("应用屏幕设置超时，请重试")); }, 15_000);
      timer.unref?.();
      const done = (settle: () => void) => { clearTimeout(timer); session.configuring.delete(configuration.requestId); settle(); };
      session.configuring.set(configuration.requestId, { resolve: () => done(resolve), reject: error => done(() => reject(error)) });
    });
    this.write(session, {
      t: "native.configure",
      requestId: configuration.requestId,
      paused: configuration.paused,
      ...(configuration.inputGeneration === undefined ? {} : { inputGeneration: configuration.inputGeneration }),
      ...(!configuration.paused && (changed || resumed) ? { capture: session.capture } : {}),
    });
    await acknowledged;
    return {
      screen: session.screen,
      width: session.capture.width,
      height: session.capture.height,
      maxFps: session.capture.fps,
      paused: session.paused,
      ...(configuration.inputGeneration === undefined ? {} : { generation: configuration.inputGeneration }),
    };
  }

  setNativeAudio(): void {
    // The Linux sender has no desktop audio yet.
  }

  signal(id: string, signal: VideoSignal): void {
    const session = this.sessions.get(id);
    if (session) this.write(session, signal);
  }

  endNativeVideo(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    this.release(session);
    this.write(session, { t: "native.close" });
    const child = session.child;
    setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 1500).unref?.();
  }

  close(): void {
    for (const id of [...this.sessions.keys()]) this.endNativeVideo(id);
  }

  private gone(id: string, session: Session, reason?: string): void {
    if (this.sessions.get(id) !== session) return;
    this.sessions.delete(id);
    this.release(session);
    if (reason) this.log(`[screen] Linux native sender could not run: ${reason}`);
    session.route({ t: "gone" });
  }

  private release(session: Session): void {
    session.cast?.close();
    session.control?.stop();
    session.control = undefined;
    for (const waiting of [...session.configuring.values()]) waiting.reject(new Error("屏幕连接已断开"));
  }

  private write(session: Session, message: object): void {
    const stdin = session.child.stdin;
    if (session.child.exitCode === null && stdin?.writable && !stdin.destroyed) stdin.write(`${JSON.stringify(message)}\n`);
  }
}
