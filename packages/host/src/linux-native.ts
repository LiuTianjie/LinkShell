import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  inputEvent,
  InputControl,
  type AppDisplay,
  type ControlState,
  type NativeVideoOffer,
  type VideoConfiguration,
  type VideoConfigured,
  type VideoSignal,
} from "./input.js";

type Route = (message: Record<string, unknown>) => void;

const STREAM_HEADER_LEN = 8;
const STREAM_MAX_RECORD = 16 * 1024 * 1024;
const STREAM_KIND_VIDEO = 0;
const STREAM_KIND_AUDIO = 1;
const STREAM_KIND_CURSOR = 2;
const STREAM_KIND_SHAPE = 3;

const videoConfiguredSchema = z.object({
  screen: z.number().int().nonnegative(),
  width: z.number().int().min(2).max(3840),
  height: z.number().int().min(2).max(16384),
  maxFps: z.number().int().min(1).max(120),
  paused: z.boolean(),
  generation: z.number().int().nonnegative().safe().optional(),
});

/** What the screen needs of the program that sends it over the direct UDP transport, on any system. */
export interface NativeVideoEngine {
  status(): Promise<{
    video: boolean;
    nativeTransport?: boolean;
    videoReconfigure?: boolean;
    keys?: boolean;
    chroma444?: boolean;
    hevc?: boolean;
    ltr?: boolean;
    audio?: boolean;
    encoder?: string;
    captureBackend?: string;
    inputBackend?: string;
  }>;
  offerNativeVideo(id: string, offer: NativeVideoOffer, route: Route): Promise<void>;
  configureNativeVideo(id: string, configuration: VideoConfiguration): Promise<VideoConfigured>;
  setNativeAudio(id: string, enabled: boolean): void;
  endNativeVideo(id: string): void;
  signal(id: string, signal: VideoSignal): void;
}

export interface LinuxMediaStatus {
  recording: boolean;
  trusted: boolean;
  app: string;
  video: boolean;
  videoReconfigure: boolean;
  nativeTransport: boolean;
  chroma444: boolean;
  keys: boolean;
  hevc: boolean;
  hwH264: boolean;
  ltr: boolean;
  audio: boolean;
  encoder?: string;
  adapter?: string;
  captureBackend?: string;
  inputBackend?: string;
}

export interface LinuxStreamOptions {
  screen: number;
  width: number;
  fps: number;
  bitrate: number;
  profile?: "main" | "baseline" | "high";
  audio?: boolean;
}

export interface LinuxStreamEvents {
  frame(unit: Buffer, key: boolean, generation: number): void;
  audio?(packet: Buffer): void;
  cursor?(x: number, y: number): void;
  shape?(shape: Record<string, unknown>): void;
  input?(event: unknown): void;
  exit(error?: string): void;
}

export interface LinuxEngineStream {
  ready: Promise<{ width: number; height: number; fps: number; encoder?: string }>;
  set(next: Partial<LinuxStreamOptions>): void;
  key(): void;
  pause(paused: boolean): void;
  setAudio(enabled: boolean): void;
  sendInput(event: unknown): void;
  end(): void;
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface LinuxHelperResolveDeps {
  platform?: NodeJS.Platform;
  arch?: string;
  homeDir?: string;
  resolvePackage?: (specifier: string) => string | undefined;
  devCheckoutCandidates?: string[];
  allowInVitest?: boolean;
}

/** Optional npm package carrying the prebuilt `linkshell-screen` ELF binary for this Linux CPU. */
export function linuxNativePackageName(arch: string = process.arch): "@linkshell/linux-x64" | "@linkshell/linux-arm64" | undefined {
  if (arch === "x64") return "@linkshell/linux-x64";
  if (arch === "arm64") return "@linkshell/linux-arm64";
  return undefined;
}

function defaultResolveLinuxPackageJson(arch: string): string | undefined {
  const req = createRequire(import.meta.url);
  try {
    // Literal specifiers so static dependency analyzers (knip) track both optional platform packages.
    if (arch === "x64") return req.resolve("@linkshell/linux-x64/package.json");
    if (arch === "arm64") return req.resolve("@linkshell/linux-arm64/package.json");
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Stages a packaged binary into the user's writable `$LINKSHELL_HOME/bin` with a SHA-256 stamp
 * when npm/pnpm installed it into a read-only global prefix without executable bits (e.g. under
 * `--ignore-scripts`). Atomic rename ensures upgrades cleanly replace stale binaries.
 */
export function stagePackagedLinuxBinary(source: string, at: string): string | undefined {
  try {
    const hash = createHash("sha256").update(readFileSync(source)).digest("hex");
    const mark = `${at}.sha256`;
    const current = () => existsSync(mark) && readFileSync(mark, "utf8").trim() === hash && isExecutable(at);
    if (current()) return at;
    mkdirSync(dirname(at), { recursive: true });
    const partial = `${at}.${process.pid}.${randomBytes(3).toString("hex")}.partial`;
    try {
      copyFileSync(source, partial);
      chmodSync(partial, 0o755);
      if (!current()) {
        renameSync(partial, at);
        writeFileSync(mark, hash);
      } else {
        rmSync(partial, { force: true });
      }
    } catch (error) {
      rmSync(partial, { force: true });
      throw error;
    }
    return isExecutable(at) ? at : undefined;
  } catch {
    return undefined;
  }
}

/** Resolves the packaged `linkshell-screen` binary from `@linkshell/linux-{x64,arm64}`. */
export function packagedLinuxScreenHelper(
  env: NodeJS.ProcessEnv = process.env,
  deps: LinuxHelperResolveDeps = {},
): string | undefined {
  const arch = deps.arch ?? process.arch;
  const pkgName = linuxNativePackageName(arch);
  if (!pkgName) return undefined;
  const pkgJson = deps.resolvePackage
    ? deps.resolvePackage(`${pkgName}/package.json`)
    : defaultResolveLinuxPackageJson(arch);
  if (!pkgJson) return undefined;
  const binPath = join(dirname(pkgJson), "bin", "linkshell-screen");
  if (!existsSync(binPath)) return undefined;
  if (isExecutable(binPath)) return binPath;
  try {
    chmodSync(binPath, 0o755);
    if (isExecutable(binPath)) return binPath;
  } catch {
    // Global prefix may be read-only; stage a writable executable copy under LINKSHELL_HOME.
  }
  const linkshellHome = deps.homeDir ?? (env.LINKSHELL_HOME || join(homedir(), ".linkshell"));
  return stagePackagedLinuxBinary(binPath, join(linkshellHome, "bin", "linkshell-screen.packaged"));
}

/**
 * Locates the native Linux single-process media engine (`linkshell-screen`).
 * Priority:
 *   1. `LINKSHELL_LINUX_SCREEN_HELPER` explicit override
 *   2. `$LINKSHELL_APP_BUNDLE/linkshell-screen`
 *   3. Local dev checkout (`apps/linux/screen/target/release/linkshell-screen`)
 *   4. Packaged optional dependency (`@linkshell/linux-x64` / `@linkshell/linux-arm64`)
 *   5. Manual user binary (`$LINKSHELL_HOME/bin/linkshell-screen`)
 */
export function linuxScreenHelper(
  env: NodeJS.ProcessEnv = process.env,
  deps: LinuxHelperResolveDeps = {},
): string | undefined {
  const platform = deps.platform ?? process.platform;
  if (platform !== "linux" || env.LINKSHELL_NATIVE_TRANSPORT === "off") return undefined;
  if (!deps.allowInVitest && env.VITEST && !env.LINKSHELL_LINUX_SCREEN_HELPER?.trim()) return undefined;

  if (env.LINKSHELL_LINUX_SCREEN_HELPER?.trim()) {
    const explicit = env.LINKSHELL_LINUX_SCREEN_HELPER.trim();
    if (isExecutable(explicit)) return explicit;
  }
  if (env.LINKSHELL_APP_BUNDLE?.trim()) {
    const bundled = join(env.LINKSHELL_APP_BUNDLE.trim(), "linkshell-screen");
    if (isExecutable(bundled)) return bundled;
  }

  const devCandidates = deps.devCheckoutCandidates ?? (() => {
    try {
      const here = dirname(fileURLToPath(import.meta.url));
      // Supports running directly from source (`packages/host/src`) or compiled (`packages/host/dist/host/src`).
      return [
        resolve(here, "../../../apps/linux/screen/target/release/linkshell-screen"),
        resolve(here, "../../../../../apps/linux/screen/target/release/linkshell-screen"),
      ];
    } catch {
      return [];
    }
  })();
  const localDev = devCandidates.find(isExecutable);
  if (localDev) return localDev;

  const packaged = packagedLinuxScreenHelper(env, deps);
  if (packaged) return packaged;

  const linkshellHome = deps.homeDir ?? (env.LINKSHELL_HOME || join(homedir(), ".linkshell"));
  const manual = join(linkshellHome, "bin", "linkshell-screen");
  return isExecutable(manual) ? manual : undefined;
}

/** Extracts UDP STUN and authenticated UDP TURN servers from WebRTC-shaped server entries. */
export function nativeIceSettings(servers: NativeVideoOffer["turnServers"]): { stunServers?: string; turnServers?: string } {
  const stun: string[] = [];
  let relay = false;
  for (const server of servers ?? []) {
    for (const raw of server.urls) {
      const url = raw.trim();
      const [address = "", query = ""] = url.slice(5).split("?");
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

/** Enumerates non-internal local interface candidate IPs, prioritizing IPv4 LAN addresses first. */
export function localCandidateIps(interfaces = networkInterfaces()): string {
  const found: string[] = [];
  for (const addresses of Object.values(interfaces)) {
    for (const address of addresses ?? []) {
      if (address.internal || address.address.toLowerCase().startsWith("fe80:")) continue;
      if (address.family === "IPv4") found.unshift(address.address);
      else found.push(address.address);
    }
  }
  return found.slice(0, 10).join(",") || "127.0.0.1";
}

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function parseDisplays(list: unknown): AppDisplay[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry: unknown) => {
    const d = entry as Partial<Record<keyof AppDisplay, unknown>> | null;
    if (!d || typeof d.screen !== "number" || !Number.isInteger(d.screen) || d.screen < 0) return [];
    return [{
      screen: d.screen,
      name: typeof d.name === "string" ? d.name.slice(0, 80) : `屏幕 ${d.screen + 1}`,
      w: typeof d.w === "number" ? d.w : 0,
      h: typeof d.h === "number" ? d.h : 0,
      main: d.main === true,
    }];
  });
}

function parseStatus(message: Record<string, unknown>): LinuxMediaStatus {
  return {
    recording: message.recording === true,
    trusted: message.trusted !== false,
    app: typeof message.app === "string" ? message.app : "LinkShell",
    video: message.video === true,
    videoReconfigure: message.videoReconfigure === true,
    nativeTransport: message.nativeTransport === true,
    chroma444: message.chroma444 === true,
    keys: message.keys === true,
    hevc: message.hevc === true,
    hwH264: message.hwH264 === true,
    ltr: message.ltr === true,
    audio: message.audio === true,
    ...(typeof message.encoder === "string" ? { encoder: message.encoder } : {}),
    ...(typeof message.adapter === "string" ? { adapter: message.adapter } : {}),
    ...(typeof message.captureBackend === "string" ? { captureBackend: message.captureBackend } : {}),
    ...(typeof message.inputBackend === "string" ? { inputBackend: message.inputBackend } : {}),
  };
}

export interface LinuxNativeDeps {
  spawn?: typeof spawn;
  ips?: () => string;
}

/**
 * Manages the singleton persistent native Linux media engine (`linkshell-screen --engine`),
 * speaking the same newline-delimited JSON contract as `LinkShell.Media.exe` on Windows
 * and `LinkShell.app` on macOS:
 * - Direct Rust UDP transport (`native.*`) with NVENC/VA-API/x264, LTR, HEVC, 4:4:4, audio, cursor shapes
 * - Zero-delay length-framed Unix socket streams (`stream.*`) for browser WebRTC & compatibility fallback.
 */
export class LinuxNativeEngine implements NativeVideoEngine {
  private child?: ChildProcess;
  private statusCache?: LinuxMediaStatus;
  private readonly videoRoutes = new Map<string, Route>();
  private readonly streamRoutes = new Map<string, Route>();
  private readonly configuring = new Map<string, Map<number, { resolve(value: VideoConfigured): void; reject(error: Error): void }>>();
  private readonly fallbackControls = new Map<string, { screen: number; control: InputControl }>();
  private statusWaiters: { resolve(status: LinuxMediaStatus): void; reject(error: Error): void }[] = [];
  private displayWaiters: { resolve(displays: AppDisplay[]): void; reject(error: Error): void }[] = [];

  constructor(
    private readonly helper: string,
    private readonly log: (message: string) => void,
    private readonly deps: LinuxNativeDeps = {},
  ) {}

  private ensure(): ChildProcess {
    if (this.child && this.child.exitCode === null && this.child.stdin && !this.child.stdin.destroyed) {
      return this.child;
    }
    const spawnFn = this.deps.spawn ?? spawn;
    const child = spawnFn(this.helper, ["--engine", "--parent-pid", String(process.pid)], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.statusCache = undefined;
    child.stdin?.on("error", () => {});
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) this.log(`[linux-media] ${text.slice(0, 1000)}`);
    });
    createInterface({ input: child.stdout! }).on("line", (line) => {
      if (line.length > 2_000_000) return;
      const msg = parseJsonLine(line);
      if (msg) this.dispatch(msg);
    });
    const teardown = (reason: string) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.statusCache = undefined;
      for (const id of this.configuring.keys()) this.cancelConfigurations(id);
      for (const entry of this.fallbackControls.values()) entry.control.stop();
      this.fallbackControls.clear();
      for (const route of this.videoRoutes.values()) route({ t: "gone" });
      this.videoRoutes.clear();
      for (const route of this.streamRoutes.values()) route({ t: "gone" });
      this.streamRoutes.clear();
      for (const waiter of this.statusWaiters.splice(0)) waiter.reject(new Error(reason));
      for (const waiter of this.displayWaiters.splice(0)) waiter.reject(new Error(reason));
    };
    child.on("error", (error) => {
      this.log(`[linux-media] engine spawn error: ${error.message}`);
      teardown(`Linux 媒体引擎启动失败：${error.message}`);
    });
    child.on("exit", (code) => {
      if (this.child === child && code && code !== 0) this.log(`[linux-media] engine exited ${code}`);
      teardown("Linux 媒体引擎已退出");
    });
    return child;
  }

  private dispatch(message: Record<string, unknown>): void {
    const kind = typeof message.t === "string" ? message.t : "";
    if (kind === "status") {
      this.statusCache = parseStatus(message);
      for (const waiter of this.statusWaiters.splice(0)) waiter.resolve(this.statusCache);
      return;
    }
    if (kind === "log" && typeof message.message === "string") {
      this.log(`[linux-media] ${message.message.slice(0, 2000)}`);
      return;
    }
    if (kind === "displays") {
      const list = parseDisplays(message.list);
      for (const waiter of this.displayWaiters.splice(0)) waiter.resolve(list);
      return;
    }
    if (typeof message.v === "string") {
      if (kind === "native.input") {
        this.postFallbackInput(message.v, message.event);
        return;
      }
      if (kind.startsWith("stream.")) {
        this.streamRoutes.get(message.v)?.(message);
        return;
      }
      const waiting = typeof message.requestId === "number" ? this.configuring.get(message.v)?.get(message.requestId) : undefined;
      if (waiting && (kind === "native.configured" || kind === "native.configure.error")) {
        if (kind === "native.configure.error") {
          waiting.reject(new Error(typeof message.message === "string" ? message.message : "屏幕设置未能应用，请重试"));
        } else {
          const parsed = videoConfiguredSchema.safeParse(message);
          if (parsed.success) waiting.resolve(parsed.data);
          else waiting.reject(new Error("电脑返回的屏幕设置无效，请重试"));
        }
      }
      this.videoRoutes.get(message.v)?.(message);
    }
  }

  private write(message: object): void {
    const child = this.ensure();
    if (child.stdin?.writable && !child.stdin.destroyed) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    }
  }

  async status(timeoutMs = 8_000): Promise<LinuxMediaStatus> {
    this.ensure();
    if (this.statusCache?.recording && this.statusCache.video && this.statusCache.inputBackend && this.statusCache.inputBackend !== "host") {
      return this.statusCache;
    }
    return new Promise<LinuxMediaStatus>((resolve, reject) => {
      const entry = {
        resolve: (value: LinuxMediaStatus) => { clearTimeout(timer); resolve(value); },
        reject: (error: Error) => { clearTimeout(timer); reject(error); },
      };
      const timer = setTimeout(() => {
        const idx = this.statusWaiters.indexOf(entry);
        if (idx >= 0) this.statusWaiters.splice(idx, 1);
        reject(new Error("Linux 媒体引擎启动超时"));
      }, timeoutMs);
      timer.unref?.();
      this.statusWaiters.push(entry);
      this.write({ t: "status" });
    });
  }

  async displays(timeoutMs = 5_000): Promise<AppDisplay[]> {
    this.ensure();
    return new Promise<AppDisplay[]>((resolve, reject) => {
      const entry = {
        resolve: (value: AppDisplay[]) => { clearTimeout(timer); resolve(value); },
        reject: (error: Error) => { clearTimeout(timer); reject(error); },
      };
      const timer = setTimeout(() => {
        const idx = this.displayWaiters.indexOf(entry);
        if (idx >= 0) this.displayWaiters.splice(idx, 1);
        reject(new Error("无法枚举 Linux 显示器"));
      }, timeoutMs);
      timer.unref?.();
      this.displayWaiters.push(entry);
      this.write({ t: "displays" });
    });
  }

  async offerNativeVideo(id: string, offer: NativeVideoOffer, route: Route): Promise<void> {
    const status = await this.status();
    if (!status.video || !status.nativeTransport) {
      throw new Error("Linux native media engine has no available encoder or display");
    }
    this.videoRoutes.set(id, route);
    const { audio, ...rest } = offer;
    const ips = this.deps.ips?.();
    this.write({
      t: "native.open",
      v: id,
      ...rest,
      ...(ips ? { ips } : {}),
      ...(audio !== undefined ? { audio } : {}),
    });
  }

  configureNativeVideo(id: string, configuration: VideoConfiguration): Promise<VideoConfigured> {
    if (!this.child || this.child.exitCode !== null || !this.videoRoutes.has(id)) {
      return Promise.reject(new Error("屏幕连接已断开"));
    }
    // Keep any fallback Host InputControl aligned when switching monitors.
    const fb = this.fallbackControls.get(id);
    if (fb && fb.screen !== configuration.screen) {
      fb.screen = configuration.screen;
      fb.control.stop();
      const nextControl = new InputControl({ state: () => {}, cursor: () => {} }, this.log);
      fb.control = nextControl;
      void nextControl.start(configuration.screen);
    }
    return new Promise((resolve, reject) => {
      const requests: Map<number, { resolve(value: VideoConfigured): void; reject(error: Error): void }> = this.configuring.get(id) ?? new Map();
      this.configuring.set(id, requests);
      const finish = () => {
        clearTimeout(timer);
        requests.delete(configuration.requestId);
        if (!requests.size) this.configuring.delete(id);
      };
      const timer = setTimeout(() => {
        finish();
        reject(new Error("应用屏幕设置超时，请重试"));
      }, 15_000);
      timer.unref?.();
      requests.set(configuration.requestId, {
        resolve: (value: VideoConfigured) => { finish(); resolve(value); },
        reject: (error: Error) => { finish(); reject(error); },
      });
      try {
        this.write({ t: "native.configure", v: id, ...configuration });
      } catch (error) {
        finish();
        reject(error);
      }
    });
  }

  setNativeAudio(id: string, enabled: boolean): void {
    if (this.videoRoutes.has(id)) this.write({ t: "native.audio", v: id, enabled });
  }

  signal(id: string, signal: VideoSignal): void {
    if (this.videoRoutes.has(id)) this.write({ ...signal, v: id });
  }

  endNativeVideo(id: string): void {
    this.cancelConfigurations(id);
    const fb = this.fallbackControls.get(id);
    if (fb) {
      fb.control.stop();
      this.fallbackControls.delete(id);
    }
    if (!this.videoRoutes.delete(id)) return;
    if (this.child && this.child.exitCode === null) this.write({ t: "native.close", v: id });
  }

  /**
   * Reports input trust state for a native session: when the engine owns input natively
   * (`x11-xtest`, `portal-remote-desktop`, `uinput`) no Host subprocess control is spawned;
   * otherwise starts Host `InputControl` as a seamless fallback.
   */
  watchControl(id: string, screen: number, listener: (state: ControlState) => void): () => void {
    if (this.statusCache && this.statusCache.inputBackend && this.statusCache.inputBackend !== "host") {
      listener({ available: true, trusted: true, app: this.statusCache.inputBackend });
      return () => {};
    }
    const control = new InputControl({ state: listener, cursor: () => {} }, this.log);
    const prev = this.fallbackControls.get(id);
    prev?.control.stop();
    this.fallbackControls.set(id, { screen, control });
    void control.start(screen);
    return () => {
      control.stop();
      if (this.fallbackControls.get(id)?.control === control) this.fallbackControls.delete(id);
    };
  }

  private postFallbackInput(id: string, event: unknown): void {
    const control = this.fallbackControls.get(id)?.control;
    if (!control || !event || typeof event !== "object") return;
    const raw = event as { t?: unknown; x?: unknown; y?: unknown };
    if (raw.t === "releaseAll") {
      control.send({ t: "up", b: "left" });
      control.send({ t: "up", b: "right" });
      return;
    }
    if ((raw.t === "down" || raw.t === "up") && typeof raw.x === "number" && typeof raw.y === "number") {
      const move = inputEvent.safeParse({ t: "move", x: raw.x, y: raw.y });
      if (move.success) control.send(move.data);
    }
    const parsed = inputEvent.safeParse(event);
    if (parsed.success && parsed.data.t !== "prompt") control.send(parsed.data);
  }

  /**
   * Opens a zero-delay length-framed Unix domain socket stream from the native Linux media
   * engine (`NVENC`/`VA-API`/`x264`), used by Host WebRTC (`werift`) and compatibility streaming.
   */
  async openStream(options: LinuxStreamOptions, on: LinuxStreamEvents): Promise<LinuxEngineStream> {
    const status = await this.status();
    if (!status.video) throw new Error("Linux native media engine cannot capture this session");
    const id = `linux-stream-${randomBytes(6).toString("hex")}`;
    const socketPath = join(tmpdir(), `linkshell-linux-stream-${process.pid}-${randomBytes(4).toString("hex")}.sock`);
    let over = false;
    let announced = false;
    let readyResolve!: (size: { width: number; height: number; fps: number; encoder?: string }) => void;
    let readyReject!: (error: Error) => void;
    const ready = new Promise<{ width: number; height: number; fps: number; encoder?: string }>((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    void ready.catch(() => {});

    let pending: Buffer = Buffer.alloc(0);
    const server = createServer((socket) => {
      server.close();
      rmSync(socketPath, { force: true });
      socket.on("error", () => {});
      socket.on("data", (chunk: Buffer) => {
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        while (pending.length >= STREAM_HEADER_LEN) {
          const length = pending.readUInt32BE(0);
          if (length > STREAM_MAX_RECORD) {
            socket.destroy();
            return;
          }
          if (pending.length < STREAM_HEADER_LEN + length) break;
          const kind = pending[4]!;
          const flags = pending[5]!;
          const generation = pending[6]!;
          const payload = pending.subarray(STREAM_HEADER_LEN, STREAM_HEADER_LEN + length);
          pending = pending.subarray(STREAM_HEADER_LEN + length);
          if (over) continue;
          if (kind === STREAM_KIND_VIDEO) {
            on.frame(payload, (flags & 1) === 1, generation);
          } else if (kind === STREAM_KIND_AUDIO) {
            on.audio?.(payload);
          } else if (kind === STREAM_KIND_CURSOR && payload.length >= 4) {
            on.cursor?.(payload.readUInt16BE(0) / 65535, payload.readUInt16BE(2) / 65535);
          } else if (kind === STREAM_KIND_SHAPE) {
            const parsed = parseJsonLine(payload.toString("utf8"));
            if (parsed) on.shape?.(parsed);
          }
        }
      });
    });

    const finish = () => {
      if (over) return;
      over = true;
      if (!announced) readyReject(new Error("Linux 屏幕流未能启动"));
      this.streamRoutes.delete(id);
      server.close();
      rmSync(socketPath, { force: true });
    };

    this.streamRoutes.set(id, (message) => {
      if (over) return;
      if (message.t === "stream.started") {
        const w = Number(message.width);
        const h = Number(message.height);
        const fps = Number(message.fps);
        if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
          announced = true;
          readyResolve({
            width: w,
            height: h,
            fps: Number.isFinite(fps) && fps > 0 ? fps : options.fps,
            ...(typeof message.encoder === "string" ? { encoder: message.encoder } : {}),
          });
        }
        return;
      }
      if (message.t === "stream.input") {
        on.input?.(message.event);
        return;
      }
      if (message.t === "stream.ended" || message.t === "gone") {
        finish();
        on.exit(typeof message.error === "string" ? message.error : message.t === "gone" ? "Linux 媒体引擎已退出" : undefined);
      }
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        try { chmodSync(socketPath, 0o600); } catch {}
        resolve();
      });
    });

    try {
      this.write({
        t: "stream.open",
        v: id,
        socket: socketPath,
        screen: options.screen,
        width: options.width,
        fps: options.fps,
        bitrate: options.bitrate,
        profile: options.profile ?? "main",
        audio: options.audio === true,
      });
    } catch (error) {
      finish();
      throw error;
    }

    return {
      ready,
      set: (next) => { if (!over) this.write({ t: "stream.set", v: id, ...next }); },
      key: () => { if (!over) this.write({ t: "stream.key", v: id }); },
      pause: (paused) => { if (!over) this.write({ t: "stream.pause", v: id, paused }); },
      setAudio: (enabled) => { if (!over) this.write({ t: "stream.audio", v: id, enabled }); },
      sendInput: (event) => { if (!over) this.write({ t: "stream.input", v: id, event }); },
      end: () => {
        if (over) return;
        this.write({ t: "stream.close", v: id });
        finish();
      },
    };
  }

  private cancelConfigurations(id: string): void {
    for (const req of this.configuring.get(id)?.values() ?? []) req.reject(new Error("屏幕连接已断开"));
    this.configuring.delete(id);
  }

  close(): void {
    for (const entry of this.fallbackControls.values()) entry.control.stop();
    this.fallbackControls.clear();
    const child = this.child;
    this.child = undefined;
    this.statusCache = undefined;
    if (!child || child.exitCode !== null) return;
    try { child.stdin?.write(`${JSON.stringify({ t: "quit" })}\n`); } catch {}
    child.stdin?.end();
    setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 1500).unref?.();
  }
}
