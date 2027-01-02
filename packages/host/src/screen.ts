import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readClipboard, writeClipboard } from "./clipboard.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { WebSocketServer, type WebSocket } from "ws";
import { RpcError, type RelayIceServer, type ScreenLockState, type ScreenMicStatus, type ScreenPrivacyState, type ScreenUnlockDesktopResult, type TurnCredentials } from "@linkshell/wire";
import { closeInputApp, inputApp, InputControl, macAppSupported, NO_APP, videoSignal, type ControlState, type NativeVideoOffer, type ScreenMatch, type StreamProfile, type VideoConfigured, type VideoSignal } from "./input.js";
import { ScreenDesktopUnlock } from "./screen-unlock.js";
import { buildLinuxCapturePlan, buildX11CaptureArgs, JpegFrameSplitter, listLinuxDisplays, probeLinuxScreen, spawnLinuxCapture } from "./linux-screen.js";
import { needsMutterScreenCast, openMutterScreenCast } from "./linux-mutter.js";
import { LADDER, Pacer, rung } from "./screen-pacer.js";
import { SCREEN_IDLE, SCREEN_TAKEN, viewerPage } from "./screen-viewer.js";
import { screenMeasurementLog } from "./screen-metrics.js";
import { captureWindows, configureWindowsCapture, WINDOWS_SHARING_DISABLED_MESSAGE, WindowsFrameSplitter, windowsDisplays, windowsHelper, windowsProfile, windowsScreenSharingEnabled } from "./windows-screen.js";
import { closeWindowsMediaEngine, windowsMediaEngine } from "./windows-media.js";
import { WindowsVideoSession, windowsMedia, type ScreenVideoSession, type WindowsVideoDeps } from "./windows-video.js";
import { prepareLinuxVideo } from "./linux-video.js";
import { LinuxNativeEngine, linuxNativePackageName, linuxScreenHelper, type NativeVideoEngine } from "./linux-native.js";
import { fallbackProfile, fallbackSize, SCREEN_RETAIN_MS, screenConfiguration, screenIdleMs, type ScreenConfiguration } from "./screen-session.js";

// Viewing the computer's screen from the phone. The host serves a small
// viewer page on a loopback port; the phone opens it through the same
// encrypted forwarder as port previews. A random token gates the port: other
// programs on this machine can't watch the screen without having Screen
// Recording permission themselves.
//
// On a Mac the picture is LinkShell.app's (apps/mac; see `input.ts`), which
// holds the system's permissions under its own name. Where the app and the
// viewer can reach each other, it is a video track the app sends the viewer
// directly (docs/v2/screen-realtime.md): the page's socket then carries only
// what the two need to find each other. Where they can't, the app encodes the
// picture for the socket instead, and the host paces it (`screen-pacer.ts`):
// H.264 frames down a pipe that loses nothing, through the forwarder, with the
// viewer's pointer and key events coming back up it. On Linux that second way
// is the only one, with ffmpeg capturing.

const run = promisify(execFile);

export interface Display {
  index: number;
  name: string;
}

/** What the phone is told when the picture can't be had for want of the permission. */
const notAllowed = (app: string) =>
  `电脑还没有允许${app ? `「${app}」` : ""}录制屏幕。在电脑上运行 linkshell screen 按提示操作，或在「系统设置 › 隐私与安全性 › 录屏与系统录音」里打开${app ? `「${app}」` : "它"}的开关，然后重新进入这个页面。`;

export interface ScreenAccess {
  supported: boolean;
  ffmpeg: boolean;
  recording: boolean | null;
  control: boolean | null;
  app?: string;
  problem?: string;
}

interface CaptureEvents {
  /** One whole frame. */
  frame(unit: Buffer, key: boolean, format?: "h264" | "jpeg"): void;
  /** The frames from here on are of another size (a capture that changes level without stopping). */
  resized?(): void;
  /** Over, and not because it was ended here; with words for the viewer when they can do something about it. */
  exit(message?: string): void;
}

/** A capture under way: how to end it, and when it has gone. */
interface Running {
  end(): void;
  gone: Promise<void>;
  ready?: Promise<{ width: number; height: number; maxFps: number }>;
  /** Whose it is. */
  on: CaptureEvents;
  /** Another level without stopping, where the capture can do that. */
  change?(level: number, profile?: StreamProfile): void;
  /** The next frame a keyframe, where the capture can do that. */
  key?(): void;
}

/** A display to capture, and its number to the app (`index` is what the viewer names it by). */
interface Capturable extends Display {
  screen: number;
  w?: number;
  h?: number;
}

async function captureReleased(capture: Running): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([capture.gone, new Promise<void>((resolve) => { timer = setTimeout(resolve, 3000); timer.unref(); })]);
  } finally { if (timer) clearTimeout(timer); }
}

/** ffmpeg's capture of an X display (Linux), for one rung of the ladder (see `screen-pacer.ts`): 0 is the best picture. */
export function captureArgs(level = 0, profile = fallbackProfile(level)): string[] {
  return buildX11CaptureArgs(level, profile);
}

/** Splits an Annex-B stream at access-unit delimiters (NAL type 9) into whole frames. */
const MAX_SPLITTER_BUFFER_BYTES = 8 * 1024 * 1024;

export class AccessUnitSplitter {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer, emit: (unit: Buffer, key: boolean) => void): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    let start = this.nextDelimiter(0);
    if (start < 0) {
      // Guard against an encoder omitting AUD NALs: never grow unboundedly while waiting for 00 00 01 09.
      if (this.buffer.length > MAX_SPLITTER_BUFFER_BYTES) {
        this.buffer = this.buffer.subarray(this.buffer.length - 4);
      }
      return;
    }
    for (;;) {
      const next = this.nextDelimiter(start + 4);
      if (next < 0) break;
      const unit = this.buffer.subarray(start, next);
      emit(unit, AccessUnitSplitter.isKey(unit));
      start = next;
    }
    this.buffer = this.buffer.subarray(start);
  }

  /** Start of the next `00 00 01 09` (with its optional leading zero) at or after `from`. */
  private nextDelimiter(from: number): number {
    for (let i = from; i + 3 < this.buffer.length; i++) {
      if (this.buffer[i] === 0 && this.buffer[i + 1] === 0 && this.buffer[i + 2] === 1 && (this.buffer[i + 3]! & 0x1f) === 9) {
        return i > 0 && this.buffer[i - 1] === 0 ? i - 1 : i;
      }
    }
    return -1;
  }

  /** Holds an IDR slice (NAL type 5). */
  static isKey(unit: Buffer): boolean {
    for (let i = 0; i + 3 < unit.length; i++) {
      if (unit[i] === 0 && unit[i + 1] === 0 && unit[i + 2] === 1 && (unit[i + 3]! & 0x1f) === 5) return true;
    }
    return false;
  }
}

/** Ends a capture. ffmpeg holding a screen can sit through SIGTERM — and through its output going away — so it is asked, then made to. */
export function endCapture(capture: ChildProcess, now = false): void {
  if (capture.exitCode !== null || capture.signalCode !== null) return;
  if (now) {
    capture.kill("SIGKILL");
    return;
  }
  capture.kill("SIGTERM");
  setTimeout(() => {
    if (capture.exitCode === null && capture.signalCode === null) capture.kill("SIGKILL");
  }, 800).unref();
}

/** What marks a process as one of our captures: the stream options no other use of ffmpeg combines. */
const CAPTURE_MARK = "-bsf:v h264_metadata=aud=insert -f h264 -";

/**
 * Captures a host left behind when it was killed (nothing reads them, and they
 * keep the screen recorder busy): ours by their arguments, orphaned by their parent.
 */
async function reapOrphanCaptures(log: (message: string) => void): Promise<number> {
  try {
    const { stdout } = await run("ps", ["-axo", "pid=,ppid=,command="], { maxBuffer: 8 * 1024 * 1024 });
    let reaped = 0;
    for (const line of stdout.split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (!match || match[2] !== "1") continue;
      const command = match[3]!;
      if (!/(^|\/)ffmpeg /.test(command) || !command.trimEnd().endsWith(CAPTURE_MARK)) continue;
      try {
        process.kill(Number(match[1]), "SIGKILL");
        reaped += 1;
      } catch {
        // Gone already, or not ours to end.
      }
    }
    if (reaped > 0) log(`[screen] ended ${reaped} screen capture${reaped === 1 ? "" : "s"} left by an earlier host`);
    return reaped;
  } catch {
    return 0;
  }
}

/**
 * The widest picture a viewer asks the video track for (`?width=`), or undefined for the app's own
 * choice. "native" is the display's own width: the app never sends more than the display has.
 */
export function videoWidth(asked: string | null): number | undefined {
  if (asked === "native") return VIDEO_WIDEST;
  const width = Number(asked);
  return Number.isInteger(width) && width >= 640 ? Math.min(width, VIDEO_WIDEST) : undefined;
}

/**
 * `match=1280x853@1.5`: the viewer's own screen, in its points and their pixels, when it wants the
 * computer's desktop at that resolution (a Mac makes a display for it; see ScreenMatch.swift).
 */
export function videoMatch(asked: string | null): ScreenMatch | undefined {
  const found = /^(\d{3,5})x(\d{3,5})@(\d(?:\.\d{1,3})?)$/.exec(asked ?? "");
  if (!found) return undefined;
  const w = Number(found[1]), h = Number(found[2]), scale = Number(found[3]);
  return w >= 800 && w <= 8192 && h >= 500 && h <= 8192 && scale >= 1 && scale <= 4 ? { w, h, scale } : undefined;
}

/** A receiver capability, not a request to disable the sender's frame-rate adaptation. */
export function videoMaxFps(asked: string | null): number | undefined {
  return asked === "30" || asked === "60" || asked === "120" ? Number(asked) : undefined;
}
/** Chroma subsampling request for direct native UDP sessions. */
function videoChroma(asked: string | null): "auto" | "444" | "420" | undefined {
  return asked === "444" || asked === "420" || asked === "auto" ? asked : undefined;
}
// A 5K display's 5120 would be past what the encoder and a phone's decoder carry at 60 frames.
const VIDEO_WIDEST = 3840;

/**
 * The address in an ICE candidate's SDP (`candidate:<foundation> <component> <transport>
 * <priority> <address> <port> typ <type> …`), and the same line with another address in its place.
 */
const candidateAddress = (sdp: string): string | undefined => sdp.split(" ")[4];

function withCandidateAddress(sdp: string, address: string): string {
  const fields = sdp.split(" ");
  fields[4] = address;
  return fields.join(" ");
}

/**
 * A browser hides the computer it runs on by offering its host candidates under a random mDNS
 * name (`<uuid>.local`) instead of an address: Chrome and Safari both do, and a page cannot turn
 * it off. libwebrtc in LinkShell.app does not resolve a remote candidate's name, so every one of
 * those pairs stays in checking and the video falls back to a reflexive path through the
 * internet — on the local network, where the floor under the bandwidth estimate (`LanFloor`) is
 * never then set, so the estimate starves and the picture is encoded far below the link's means.
 *
 * The host runs on that same local network and can resolve the name (mDNSResponder on macOS,
 * Avahi where it is installed), so it does it here, before the candidate reaches the app. An
 * address that doesn't resolve is passed on as it came: the app will do no worse with it.
 */
export async function resolvedCandidate(
  sdp: string,
  resolve: (name: string) => Promise<string> = mdns,
  timeoutMs = 400,
): Promise<string> {
  const address = candidateAddress(sdp);
  if (!address?.toLowerCase().endsWith(".local")) return sdp;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const resolved = await Promise.race([
      resolve(address),
      new Promise<undefined>((done) => {
        timer = setTimeout(() => done(undefined), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return resolved ? withCandidateAddress(sdp, resolved) : sdp;
  } catch {
    return sdp;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const mdns = async (name: string) => (await lookup(name, { family: 4 })).address;

/** What a viewer sends by itself, with no one doing anything. */
const VIEWER_OWN = new Set(["ack", "ping", "measure", "keyframe", "hidden", "mic.status"]);

const UNSUPPORTED_MIC_STATUS: ScreenMicStatus = {
  supported: false,
  installed: false,
  active: false,
  autoSwitch: true,
};

function normalizeMicStatus(message: Record<string, unknown>): ScreenMicStatus {
  return {
    supported: message.supported === true,
    installed: message.installed === true,
    ...(message.installing === true ? { installing: true } : {}),
    active: message.active === true,
    autoSwitch: message.autoSwitch !== false,
    ...(typeof message.deviceName === "string" ? { deviceName: message.deviceName } : {}),
    ...(typeof message.inputClients === "number" ? { inputClients: message.inputClients } : {}),
    ...(typeof message.error === "string" && message.error ? { error: message.error } : {}),
  };
}

/** What `offerVideo` needs of the viewer it offers the picture to. */
interface VideoViewer {
  /** The viewer's own screen, when it asked for the desktop at that resolution. */
  match?: ScreenMatch;
  /** Whether the viewer requested desktop audio streaming (`?audio=1`). */
  audio?: boolean;
  closed(): boolean;
  claim(): void;
  tell(message: object): void;
  refuse(message: string): void;
  lost(): void;
  input(message: unknown): void;
  /** The sender says whether the track goes through a TURN relay now. */
  path(relayed: boolean): void;
  /** The sender saw someone use the picture (its channels, which bypass this host). */
  activity(): void;
  /** Records that the viewer was already sent `{ native: { t: "off" } }` so fallback won't duplicate it. */
  nativeOff?(): void;
}

const RECENT_TOKENS = 4;
type ScreenRtcOffReason = "rtc_unsupported_fallback" | "negotiation_failed" | "transport_disconnected";
type HostVideoSession = ScreenVideoSession & {
  /** Native/embedded transports own input & cursor directly; publish trust state without spawning InputControl. */
  watchControl?: (listener: (state: ControlState) => void) => () => void;
  promptControl?: () => void;
  /** Optional WebSocket fallback input sink for transports that own input internally (e.g. LinkShell.Media.exe). */
  sendInput?: (message: unknown) => void;
};

/** The loopback viewer server; started on first use, one capture per watching device. */
export interface ScreenClipboard {
  read(): Promise<{ text: string }>;
  write(text: string): Promise<{ ok: boolean }>;
}

/** The most text a viewer may put on, or take from, the computer's clipboard in one go. */
const CLIPBOARD_TEXT = 100_000;

/**
 * The viewer page's two clipboard buttons, where nothing else carries them: a browser that
 * opened the page itself, and the phone app. (The web console calls the RPC instead.) Before
 * this the page sent these and nobody answered: the buttons said "synced" and did nothing.
 */
export async function answerClipboard(message: unknown, clipboard: ScreenClipboard): Promise<Record<string, unknown>> {
  const { t, text } = (message ?? {}) as { t?: unknown; text?: unknown };
  try {
    if (t === "clipboard.read") return { clipboard: { text: (await clipboard.read()).text.slice(0, CLIPBOARD_TEXT) } };
    if (typeof text !== "string" || !text || text.length > CLIPBOARD_TEXT) return { clipboardResult: { ok: false, message: "剪贴板内容为空或过长" } };
    await clipboard.write(text);
    return { clipboardResult: { ok: true } };
  } catch (error) {
    return { clipboardResult: { ok: false, message: (error instanceof Error ? error.message : String(error)).slice(0, 200) } };
  }
}

export class ScreenShare {
  private server?: Server;
  /** Two starts at once (the phone and a desktop, a retry) must share one bind, not read an unbound address. */
  private listening?: Promise<number>;
  private tokens: string[] = [];
  private displays: Capturable[] = [];
  private displaysListedAt = 0;
  private readonly captures = new Set<ChildProcess>();
  /**
   * The capture that has the screen. The system gives it to one at a time, and
   * one started while another still holds it never gets a frame, even after
   * the other has gone: the next starts once this one has.
   */
  private holder?: Running;
  private turn: Promise<unknown> = Promise.resolve();
  /** The viewer the app is sending the screen to as a video track. One at a time, like captures. */
  private video?: { id: string; taken(): void };
  private readonly controls = new Set<InputControl>();
  private readonly viewers = new Map<WebSocket, () => void>();
  private readonly viewerListeners = new Set<() => void>();
  private readonly desktopUnlock: ScreenDesktopUnlock;
  private privacyState: { curtain: boolean; lockOnDisconnect: boolean } = {
    curtain: false,
    lockOnDisconnect: false,
  };

  constructor(
    private readonly log: (message: string) => void,
    /** The servers both ends ask for their public address, to reach each other directly. */
    private readonly iceServers: () => string[] = () => [],
    /** The gateway's TURN server, for video that finds no direct path; undefined where there is none to use. */
    private readonly relayServers: () => Promise<TurnCredentials | undefined> | undefined = () => undefined,
    private readonly onLockScreen?: () => void | Promise<void>,
  ) {
    this.desktopUnlock = new ScreenDesktopUnlock({ log });
    void reapOrphanCaptures(log);
  }

  lockState(): Promise<ScreenLockState> {
    return this.desktopUnlock.lockState();
  }

  unlockDesktop(password: string): Promise<ScreenUnlockDesktopResult> {
    return this.desktopUnlock.unlockDesktop(password);
  }

  /** The computer's clipboard, as the viewer page's buttons use it. Replaced in tests. */
  clipboard: ScreenClipboard = { read: () => readClipboard(), write: (text) => writeClipboard(text) };

  hasActiveViewers(): boolean {
    return this.viewers.size > 0;
  }

  onViewersChanged(listener: () => void): () => void {
    this.viewerListeners.add(listener);
    return () => {
      this.viewerListeners.delete(listener);
    };
  }

  privacy(params: { curtain?: boolean; lockOnDisconnect?: boolean } = {}): ScreenPrivacyState {
    // Only macOS LinkShell.app implements the local privacy curtain; never falsely advertise it on Windows/Linux.
    const curtainSupported = process.platform === "darwin";
    const lockSupported = process.platform === "darwin" || process.platform === "win32" || process.platform === "linux";
    if (params.curtain !== undefined) this.privacyState.curtain = curtainSupported && params.curtain;
    if (params.lockOnDisconnect !== undefined) this.privacyState.lockOnDisconnect = lockSupported && params.lockOnDisconnect;
    if (curtainSupported && !process.env.VITEST && (params.curtain !== undefined || params.lockOnDisconnect !== undefined)) {
      inputApp(this.log)?.setPrivacy({
        curtain: this.privacyState.curtain,
        lockOnDisconnect: this.privacyState.lockOnDisconnect,
      });
    }
    return {
      curtain: curtainSupported ? this.privacyState.curtain : false,
      lockOnDisconnect: lockSupported ? this.privacyState.lockOnDisconnect : false,
      supported: lockSupported,
    };
  }

  private notifyViewersChanged(): void {
    for (const listener of this.viewerListeners) {
      try {
        listener();
      } catch (error) {
        this.log(`[screen] viewer listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private triggerDisconnectLockIfEnabled(): void {
    if (this.viewers.size > 0) return;
    if (this.privacyState.curtain) {
      this.privacyState.curtain = false;
      if (process.platform === "darwin" && !process.env.VITEST) {
        inputApp(this.log)?.setPrivacy({ curtain: false });
      }
    }
    if (!this.privacyState.lockOnDisconnect) return;
    if (this.onLockScreen) {
      void Promise.resolve(this.onLockScreen()).catch((error: unknown) => {
        this.log(`[screen] lockOnDisconnect hook failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }
    if (process.env.VITEST) return;
    if (process.platform === "darwin") {
      // Prefer LinkShell.app's real screen lock (⌃⌘Q + displaysleepnow); fall back to pmset.
      const lockedByApp = inputApp(this.log)?.lockScreen() === true;
      if (!lockedByApp) {
        void run("/usr/bin/pmset", ["displaysleepnow"], { timeout: 3000 }).catch(() => {});
      }
    } else if (process.platform === "win32") {
      void run("rundll32.exe", ["user32.dll,LockWorkStation"], { timeout: 3000 }).catch(() => {});
    } else if (process.platform === "linux") {
      void run("loginctl", ["lock-session"], { timeout: 3000 }).catch(() => {});
    }
  }

  /**
   * What the gateway lends for relaying the picture. A gateway slow to answer costs the picture its
   * relay, never a wait: the answer is kept for the next screen.
   */
  private async lendRelay(): Promise<TurnCredentials | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve(this.relayServers()),
        // Cached credentials resolve in 0 ms; allow 1500 ms for cold TURN fetches on cellular/WAN links.
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 1500); }),
      ]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Both ends' ICE servers: the gateway's own STUN and TURN, then the public STUN. */
  private servers(relay: TurnCredentials | undefined): RelayIceServer[] {
    return [...(relay?.servers ?? []), ...this.iceServers().map((url) => ({ urls: [url] }))];
  }


  async start(): Promise<{ port: number; token: string; displays: Display[] }> {
    const [displays, port] = await Promise.all([this.listDisplays(), this.listen()]);
    this.displays = displays;
    this.displaysListedAt = displays.length ? Date.now() : 0;
    if (!displays.length) throw RpcError.app("not_supported", "没有找到可以捕获的屏幕");
    // A fresh token per start; only the last few keep working, so devices starting
    // at the same time (the phone and a desktop) don't lock each other out.
    const token = randomBytes(24).toString("base64url");
    this.tokens = [token, ...this.tokens].slice(0, RECENT_TOKENS);
    return { port, token, displays: displays.map(({ index, name }) => ({ index, name })) };
  }

  private async listDisplays(): Promise<Capturable[]> {
    if (process.platform === "win32") {
      if (!windowsScreenSharingEnabled()) throw RpcError.app("not_supported", WINDOWS_SHARING_DISABLED_MESSAGE);
      const native = windowsMediaEngine(this.log);
      if (native) {
        try {
          const list = await native.displays();
          if (list.length > 0) return list.map(({ screen, name, w, h }) => ({ index: screen, screen, name, w, h }));
        } catch (error) {
          this.log(`[screen] native Windows media display list fell back: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return (await windowsDisplays()).map(({ screen, name, w, h }) => ({ index: screen, screen, name, w, h }));
    }
    if (process.platform === "darwin") {
      const app = inputApp(this.log);
      if (!app) throw RpcError.app("not_supported", NO_APP);
      const displays = await app.displays();
      return displays.map(({ screen, name, w, h }) => ({ index: screen, screen, name: name || `屏幕 ${screen + 1}`, w, h }));
    }
    if (process.platform !== "linux") throw RpcError.app("not_supported", "这台电脑的系统暂不支持查看屏幕");
    const native = this.linuxNativeEngine();
    if (native) {
      try {
        const list = await native.displays();
        if (list.length > 0) return list.map(({ screen, name, w, h }) => ({ index: screen, screen, name, w, h }));
      } catch (error) {
        this.log(`[screen] native Linux display list fell back: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const diag = await probeLinuxScreen();
    if (!diag.recording) throw RpcError.app("not_supported", diag.problem || "查看屏幕需要电脑上装有 ffmpeg 或 Wayland 录屏组件");
    return listLinuxDisplays();
  }

  private listen(): Promise<number> {
    this.listening ??= this.bind().catch((error: unknown) => {
      this.server?.close();
      this.server = undefined;
      this.listening = undefined;
      throw error;
    });
    return this.listening;
  }

  private bind(): Promise<number> {
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (!this.authorized(url)) {
        response.writeHead(403).end();
        return;
      }
      // Measuring (LINKSHELL_SCREEN_CLOCK=1): every viewer reads the clock the app shows, whoever made its address.
      if (process.env.LINKSHELL_SCREEN_CLOCK === "1" && !url.searchParams.has("measure")) {
        url.searchParams.set("measure", "sync");
        response.writeHead(302, { location: `${url.pathname}${url.search}`, "cache-control": "no-store" }).end();
        return;
      }
      const appManagedLoading = url.searchParams.get("nativeLoading") === "1" || url.searchParams.get("transport") === "native";
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(viewerPage(process.platform, "zh", { appManagedLoading }));
    });
    const sockets = new WebSocketServer({ noServer: true });
    sockets.on("error", (error) => {
      this.log(`[screen] websocket server error: ${error instanceof Error ? error.message : String(error)}`);
    });
    server.on("upgrade", (request, socket, head) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname !== "/stream" || !this.authorized(url)) {
        socket.destroy();
        return;
      }
      // "low": the viewer is reached through a gateway, which should carry messages rather than video.
      const relayed = url.searchParams.get("q") === "low";
      // "video": the viewer can take the picture as a video track.
      const video = url.searchParams.get("video") === "1";
      const width = videoWidth(url.searchParams.get("width"));
      const maxFps = videoMaxFps(url.searchParams.get("maxFps"));
      const diagnostics = url.searchParams.get("diagnostics") === "1";
      // "hevc": the receiver decodes HEVC (the iOS app's native one); the app offers it first and H.264 after.
      const codec = url.searchParams.get("codec") === "hevc" ? "hevc" : undefined;
      // "turn": the viewer takes a TURN login along with the address, and knows a relayed picture can end for being
      // unused. Older ones drop the login (and WebRTC then refuses the whole configuration): they get neither.
      const turn = url.searchParams.get("turn") === "1";
      const match = videoMatch(url.searchParams.get("match"));
      const audio = url.searchParams.get("audio") === "1";
      const control = url.searchParams.get("control") === "1";
      const nativeTransport = url.searchParams.get("transport") === "native";
      const chroma = videoChroma(url.searchParams.get("chroma"));
      const fastRelay = url.searchParams.get("fastRelay") === "1";
      sockets.handleUpgrade(request, socket, head, (ws) => this.stream(ws, Number(url.searchParams.get("display") ?? NaN), relayed, video, width, maxFps, diagnostics, codec, turn, match, audio, control, nativeTransport, chroma, fastRelay));
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        server.on("error", (error) => {
          this.log(`[screen] http server error: ${error instanceof Error ? error.message : String(error)}`);
        });
        resolve((server.address() as AddressInfo).port);
      });
    });
  }

  private authorized(url: URL): boolean {
    const given = Buffer.from(url.searchParams.get("token") ?? "");
    return this.tokens.some((token) => {
      const expected = Buffer.from(token);
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
  }

  /**
   * Whether the screen can be watched and controlled. On a Mac that is the
   * app's to say; with `ask`, the app opens its window for what is missing.
   * (`ffmpeg`: whether what captures is there — ffmpeg itself on Linux.)
   */
  async access(ask: boolean): Promise<ScreenAccess> {
    if (process.platform === "win32") {
      const found = Boolean(windowsHelper());
      if (!windowsScreenSharingEnabled()) {
        return { supported: true, ffmpeg: found, recording: false, control: false, app: "LinkShell", problem: WINDOWS_SHARING_DISABLED_MESSAGE };
      }
      try {
        const displays = await windowsDisplays();
        return { supported: true, ffmpeg: true, recording: displays.length > 0, control: true, app: "LinkShell" };
      } catch (error) {
        return { supported: true, ffmpeg: found, recording: false, control: false, problem: (error as Error).message };
      }
    }
    if (process.platform === "linux") {
      const native = this.linuxNativeEngine();
      if (native) {
        try {
          const status = await native.status();
          if (status.recording) {
            const nativeOwnsInput = Boolean(status.inputBackend && status.inputBackend !== "host");
            const encoderTag = status.encoder ? ` (native ${status.encoder})` : " (native)";
            if (nativeOwnsInput) {
              return {
                supported: true,
                ffmpeg: true,
                recording: true,
                control: status.trusted,
                app: `${status.inputBackend}${encoderTag}`,
              };
            }
            const diag = await probeLinuxScreen();
            return {
              supported: true,
              ffmpeg: true,
              recording: true,
              control: diag.control,
              ...(diag.inputBackend ? { app: `${diag.inputBackend}${encoderTag}` } : { app: `native${status.encoder ? ` ${status.encoder}` : ""}` }),
              ...(!diag.control && diag.problem ? { problem: diag.problem } : {}),
            };
          }
        } catch {
          // Fall through to legacy CLI diagnostics below.
        }
      }
      const diag = await probeLinuxScreen();
      return {
        supported: diag.displayServer !== "headless",
        ffmpeg: diag.recording,
        recording: diag.recording,
        control: diag.control,
        ...(diag.inputBackend ? { app: diag.inputBackend } : {}),
        ...(diag.problem ? { problem: diag.problem } : {}),
      };
    }
    const supported = macAppSupported();
    if (process.platform !== "darwin") return { supported, ffmpeg: false, recording: null, control: null, problem: "暂时只支持 macOS、Windows 和 Linux 电脑" };
    const app = inputApp(this.log);
    if (!app) {
      const problem =
        supported
          ? "这次安装缺少 LinkShell.app（可选组件 @linkshell/mac 没有装上）。重新安装一次即可：npm install -g linkshell-cli"
          : "不支持这台 Mac 的处理器架构";
      return { supported, ffmpeg: false, recording: null, control: null, problem };
    }
    try {
      const status = await app.access();
      if (ask && (!status.recording || !status.trusted)) await app.ask();
      return { supported, ffmpeg: true, recording: status.recording, control: status.trusted, app: status.app };
    } catch (error) {
      return { supported, ffmpeg: true, recording: null, control: null, problem: (error as Error).message };
    }
  }

  /** Starts a capture where it may record. Undefined when it may not: the viewer has been told why. */
  private async capture(screen: number, level: number, on: CaptureEvents, profile = fallbackProfile(level), wanted: () => boolean = () => true): Promise<Running | undefined> {
    let ended = false;
    let leave = () => {};
    const gone = new Promise<void>((resolve) => (leave = resolve));
    if (process.platform === "darwin") {
      const app = inputApp(this.log);
      if (!app) {
        on.exit(NO_APP);
        return undefined;
      }
      const status = await app.access();
      if (!wanted()) return undefined;
      if (!status.recording) {
        // Someone may be at the computer: the app's window for its permissions comes up there.
        void app.ask().catch(() => {});
        on.exit(notAllowed(status.app));
        return undefined;
      }
      let size: number | undefined;
      const stream = await app.stream(screen, profile, {
        frame: (unit, key, generation) => {
          if (ended || !wanted()) return;
          if (size !== undefined && generation !== size) on.resized?.();
          size = generation;
          on.frame(unit, key);
        },
        exit: (error) => {
          leave();
          if (ended || !wanted()) return;
          if (error) this.log(`[screen] the app's capture ended: ${error}`);
          on.exit(!error ? undefined : /permission|not allowed|not authorized|denied|declined/i.test(error) ? notAllowed(status.app) : "屏幕捕获失败");
        },
      });
      const ready = stream.ready.then(({ width, height, fps }) => ({ width, height, maxFps: fps }));
      void ready.catch(() => {});
      return {
        on,
        gone,
        ready,
        end: () => {
          ended = true;
          stream.end();
          leave();
        },
        change: (next, requested) => stream.set(requested ?? rung(next)),
        key: () => stream.key(),
      };
    }
    if (!wanted()) return undefined;
    const windows = process.platform === "win32";
    let format: "h264" | "jpeg" = windows ? "jpeg" : "h264";
    let primary: ChildProcess;
    let output: NodeJS.ReadableStream;
    let stderrSources: NodeJS.ReadableStream[];
    let children: ChildProcess[];
    let stopCapture: (force?: boolean) => void;
    if (windows) {
      primary = captureWindows(screen, { ...profile, quality: windowsProfile(level).quality });
      output = primary.stdout!;
      stderrSources = [primary.stderr!];
      children = [primary];
      stopCapture = (force) => endCapture(primary, force);
    } else {
      const linuxEngine = this.linuxNativeEngine();
      if (linuxEngine) {
        const status = await linuxEngine.status().catch(() => undefined);
        if (!wanted()) return undefined;
        if (status?.video) {
          try {
            let size: number | undefined;
            const stream = await linuxEngine.openStream(
              { screen, width: profile.width, fps: profile.fps, bitrate: profile.bitrate, profile: "main", audio: false },
              {
                frame: (unit, key, generation) => {
                  if (ended || !wanted()) return;
                  if (size !== undefined && generation !== size) on.resized?.();
                  size = generation;
                  on.frame(unit, key, "h264");
                },
                exit: (error) => {
                  leave();
                  if (ended || !wanted()) return;
                  if (error) this.log(`[screen] native Linux capture ended: ${error}`);
                  on.exit(error ? "屏幕捕获失败" : undefined);
                },
              },
            );
            const ready = stream.ready.then(({ width, height, fps }) => ({ width, height, maxFps: fps }));
            void ready.catch(() => {});
            return {
              on,
              gone,
              ready,
              end: () => {
                ended = true;
                stream.end();
                leave();
              },
              change: (next, requested) => {
                const nextProfile = requested ?? rung(next);
                stream.set({ width: nextProfile.width, fps: nextProfile.fps, bitrate: nextProfile.bitrate });
              },
              key: () => stream.key(),
            };
          } catch (error) {
            this.log(`[screen] native Linux compatibility stream fell back: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      const diag = await probeLinuxScreen();
      if (!wanted()) return undefined;
      const displays = diag.displayServer !== "headless" ? await listLinuxDisplays() : [];
      if (!wanted()) return undefined;
      const targetDisplay = displays.find((d) => d.screen === screen || d.index === screen) ?? displays[0];
      const cast = needsMutterScreenCast(diag.captureBackend) ? await openMutterScreenCast() : undefined;
      if (!wanted()) {
        cast?.close();
        return undefined;
      }
      const env = cast ? { ...process.env, LINKSHELL_PIPEWIRE_NODE: cast.node } : process.env;
      const plan = buildLinuxCapturePlan(diag, level, profile, targetDisplay, env);
      if (!diag.recording && !plan) {
        on.exit(diag.problem || "屏幕捕获组件未安装");
        leave();
        return undefined;
      }
      if (plan) {
        const spawned = spawnLinuxCapture(plan);
        if (cast) spawned.primary.once("close", () => cast.close());
        format = plan.format;
        primary = spawned.primary;
        output = spawned.output;
        stderrSources = spawned.stderrSources;
        children = spawned.children;
        stopCapture = spawned.stop;
      } else {
        primary = spawn("ffmpeg", captureArgs(level, profile), { stdio: ["ignore", "pipe", "pipe"] });
        output = primary.stdout!;
        stderrSources = [primary.stderr!];
        children = [primary];
        stopCapture = (force) => endCapture(primary, force);
      }
    }
    for (const child of children) this.captures.add(child);
    const splitter = new AccessUnitSplitter();
    const jpeg = windows ? new WindowsFrameSplitter() : new JpegFrameSplitter();
    let errors = "";
    output.on("data", (chunk: Buffer) => {
      if (ended || !wanted()) return;
      try {
        if (format === "jpeg") jpeg.push(chunk, frame => on.frame(frame, true, "jpeg"));
        else splitter.push(chunk, (unit, key) => on.frame(unit, key, "h264"));
      } catch (error) {
        errors = (error as Error).message;
        stopCapture(true);
      }
    });
    for (const errStream of stderrSources) {
      errStream.on("data", (chunk: Buffer) => (errors = (errors + chunk.toString()).slice(-2000)));
    }
    const finished = (code: number, said: string) => {
      leave();
      if (ended || !wanted()) return;
      if (code) this.log(`[screen] capture exited ${code}: ${said.trim()}`);
      on.exit(code ? "屏幕捕获失败" : undefined);
    };
    primary.on("error", (error) => finished(-1, error.message));
    for (const child of children) {
      child.on("exit", () => this.captures.delete(child));
    }
    primary.on("exit", (code) => {
      finished(code ?? 0, errors);
    });
    return {
      on,
      gone,
      end: () => {
        ended = true;
        stopCapture();
      },
      ...(windows ? {
        change: (next: number, requested?: StreamProfile) => configureWindowsCapture(primary, { t: "profile", ...(requested ?? profile), quality: windowsProfile(next).quality }),
        key: () => configureWindowsCapture(primary, { t: "keyframe" }),
      } : {}),
    };
  }

  /** Takes the screen for a new capture: whatever holds it is ended, and has left, before the new one starts. */
  private take(screen: number, level: number, on: CaptureEvents, wanted: () => boolean, profile = fallbackProfile(level)): Promise<Running | undefined> {
    const mine = this.turn.then(async () => {
      if (!wanted()) return undefined;
      this.video?.taken();
      const previous = this.holder;
      if (previous) {
        this.holder = undefined;
        previous.end();
        // Another device's picture ends here; a viewer changing its own just carries on.
        if (previous.on !== on) previous.on.exit(SCREEN_TAKEN);
        await captureReleased(previous);
      }
      if (!wanted()) return undefined;
      const running = await this.capture(screen, level, on, profile, wanted);
      if (!wanted()) {
        running?.end();
        return undefined;
      }
      this.holder = running;
      return running;
    });
    this.turn = mine.catch(() => {});
    return mine;
  }

  private linuxNative?: LinuxNativeEngine;
  private loggedMissingLinuxNative = false;

  private linuxNativeEngine(): LinuxNativeEngine | undefined {
    const helper = linuxScreenHelper();
    if (!helper) {
      if (process.platform === "linux" && !this.loggedMissingLinuxNative && process.env.LINKSHELL_NATIVE_TRANSPORT !== "off" && !process.env.VITEST) {
        this.loggedMissingLinuxNative = true;
        const pkg = linuxNativePackageName();
        this.log(
          pkg
            ? `[screen] Linux native UDP engine (linkshell-screen) not found; reinstall/upgrade linkshell-cli without --omit=optional (${pkg}) for direct native screen`
            : `[screen] Linux native UDP engine (linkshell-screen) not prebuilt for ${process.arch}; falling back to compatibility mode`,
        );
      }
      return undefined;
    }
    this.linuxNative ??= new LinuxNativeEngine(helper, this.log);
    return this.linuxNative;
  }

  /**
   * Offers a direct Rust UDP screen session (`native.open` / `native.offer` / `native.answer`)
   * when both viewer (`?transport=native`) and helper (`status.nativeTransport === true`) support it.
   * Returns `undefined` when unavailable so the caller immediately proceeds with WebRTC `offerVideo`.
   */
  private async offerNativeVideo(
    screen: number,
    maxWidth: number | undefined,
    maxFps: number | undefined,
    diagnostics: boolean,
    codec: "hevc" | undefined,
    chroma: "auto" | "444" | "420" | undefined,
    turn: boolean,
    viewer: VideoViewer,
    fastRelay = false,
  ): Promise<HostVideoSession | "refused" | undefined> {
    if (process.env.LINKSHELL_SCREEN_VIDEO === "off" || process.env.LINKSHELL_NATIVE_TRANSPORT === "off") return undefined;

    const fps = Number(process.env.LINKSHELL_SCREEN_FPS);
    const offerPayload = {
      screen,
      ...(fps >= 1 && fps <= 120 ? { fps } : {}),
      ...(maxWidth ? { maxWidth } : {}),
      ...(maxFps ? { maxFps } : {}),
      ...(codec ? { codec } : {}),
      ...(chroma ? { chroma } : {}),
      ...(viewer.match ? { match: viewer.match } : {}),
      ...(viewer.audio ? { audio: true } : {}),
      ...(fastRelay ? { fastRelay: true } : {}),
    };

    const linuxEngine = process.platform === "linux" ? this.linuxNativeEngine() : undefined;
    if (process.platform === "win32" || linuxEngine) {
      if (!linuxEngine && !windowsScreenSharingEnabled()) {
        viewer.refuse(WINDOWS_SHARING_DISABLED_MESSAGE);
        return "refused";
      }
      const nativeEngine: NativeVideoEngine | undefined = linuxEngine ?? windowsMediaEngine(this.log);
      const system = linuxEngine ? "Linux" : "Windows";
      if (!nativeEngine || typeof nativeEngine.offerNativeVideo !== "function") return undefined;
      const status = await nativeEngine.status().catch((error: unknown) => {
        if (linuxEngine) {
          this.log(`[screen] Linux native UDP engine status probe failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        return undefined;
      });
      if (!status?.video || !status.nativeTransport) {
        if (linuxEngine && status) {
          this.log(
            `[screen] Linux native UDP engine unavailable (video=${status.video}, encoder=${status.encoder ?? "none"}, capture=${status.captureBackend ?? "none"}); install libx264 or enable VA-API/NVENC for direct native screen`,
          );
        }
        return undefined;
      }
      if (viewer.closed()) return "refused";
      const lending = turn ? this.lendRelay() : undefined;
      viewer.claim();
      this.video?.taken();
      const holder = this.holder;
      if (holder) {
        this.holder = undefined;
        holder.end();
        holder.on.exit(SCREEN_TAKEN);
        await captureReleased(holder);
      }
      if (viewer.closed()) return "refused";
      const id = `${linuxEngine ? "linux" : "win"}-native-${randomBytes(6).toString("hex")}`;
      const mine = {
        id,
        taken: () => {
          if (this.video === mine) this.video = undefined;
          nativeEngine.endNativeVideo(id);
          viewer.refuse(SCREEN_TAKEN);
        },
      };
      this.video = mine;
      const relay = await lending;
      if (viewer.closed() || this.video !== mine) {
        if (this.video === mine) this.video = undefined;
        return "refused";
      }
      const turnServers = this.servers(relay);
      const relayKbps = relay?.maxKbps;
      viewer.tell({
        native: {
          t: "config",
          turnServers,
          ...(relayKbps ? { relayKbps } : {}),
          ...(fastRelay ? { fastRelay: true } : {}),
        },
      });
      const nativeOfferPayload: NativeVideoOffer = {
        ...offerPayload,
        ...(turnServers.length ? { turnServers } : {}),
        ...(relayKbps ? { relayKbps } : {}),
      };
      let everConnected = false;
      let lastStats = 0;
      try {
        await nativeEngine.offerNativeVideo(id, nativeOfferPayload, (message) => {
          if (this.video !== mine) return;
          const kind = String(message.t);
          if (kind === "gone") {
            this.log(`[screen] ${system} native UDP transport ended: ${linuxEngine ? "its sender exited" : "LinkShell.Media exited"}`);
            viewer.lost();
          } else if (kind === "native.state") {
            const st = String(message.state ?? "");
            if (st === "connected") {
              everConnected = true;
              this.log(`[screen] ${system} native Rust UDP screen transport connected`);
            }
            if (st === "failed" && !everConnected) {
              viewer.nativeOff?.();
              viewer.tell({ native: { t: "off", reason: typeof message.reason === "string" ? message.reason : "native_failed" } });
              return;
            }
            if (st === "failed" || st === "disconnected") {
              viewer.lost();
              return;
            }
            const { v: _viewer, t: _kind, ...rest } = message;
            viewer.tell({ native: { ...rest, t: "state" } });
          } else if (kind === "native.path") {
            viewer.path(message.relayed === true);
          } else if (kind === "native.activity") {
            viewer.activity();
          } else if (kind === "control.hint" && typeof message.message === "string" && message.message) {
            viewer.tell({ notice: message.message.slice(0, 400) });
          } else if (kind === "native.candidate" && typeof message.candidate === "string" && message.candidate.length > 0) {
            const { v: _viewer, t: _kind, ...rest } = message;
            viewer.tell({ native: { ...rest, t: "candidate" } });
          } else if (kind === "native.offer") {
            const { v: _viewer, t: _kind, ...rest } = message;
            viewer.tell({
              native: {
                ...rest,
                ...(turnServers.length ? { turnServers } : {}),
                ...(relayKbps ? { relayKbps } : {}),
                ...(fastRelay ? { fastRelay: true } : {}),
                t: "offer",
              },
            });
          } else if (kind === "native.stats" && diagnostics && Date.now() - lastStats >= 5000) {
            lastStats = Date.now();
            const { v: _viewer, t: _kind, ...rest } = message;
            viewer.tell({ native: { ...rest, t: "stats" } });
          }
        });
      } catch (error) {
        if (this.video === mine) this.video = undefined;
        // A Linux capture the transport cannot take (JPEG, two processes) leaves the viewer its video track.
        if (linuxEngine) { this.log(`[screen] Linux native UDP transport unavailable: ${String(error)}`); return undefined; }
        throw error;
      }
      if (viewer.closed() || this.video !== mine) {
        nativeEngine.endNativeVideo(id);
        if (this.video === mine) this.video = undefined;
        return "refused";
      }
      return {
        id,
        native: true,
        reconfigure: status.videoReconfigure === true,
        keys: status.keys === true,
        configure: (configuration) => nativeEngine.configureNativeVideo(id, configuration),
        signal: (message) => nativeEngine.signal(id, message),
        setAudio: (enabled) => nativeEngine.setNativeAudio(id, enabled),
        watchControl: (listener) => {
          // Use the Linux native engine's own Portal/XTest/uinput backend when active, falling back to Host InputControl only when backend is "host".
          if (linuxEngine) return linuxEngine.watchControl(id, screen, listener);
          listener({ available: true, trusted: true, app: "LinkShell" });
          return () => {};
        },
        end: () => nativeEngine.endNativeVideo(id),
      };
    }

    if (process.platform !== "darwin") return undefined;
    const app = inputApp(this.log);
    if (!app || typeof app.offerNativeVideo !== "function") return undefined;
    const status = await app.access(8000, { cachedMs: 5000 });
    if (!status.video || !status.nativeTransport) return undefined;
    if (!status.recording) {
      void app.ask().catch(() => {});
      viewer.refuse(notAllowed(status.app));
      return "refused";
    }
    if (viewer.closed()) return "refused";
    const lending = turn ? this.lendRelay() : undefined;
    viewer.claim();
    this.video?.taken();
    const holder = this.holder;
    if (holder) {
      holder.end();
      holder.on.exit(SCREEN_TAKEN);
      await captureReleased(holder);
      if (this.holder === holder) this.holder = undefined;
    }
    if (viewer.closed()) return "refused";
    const id = `native-${randomBytes(6).toString("hex")}`;
    let latestControlState: ControlState = {
      available: true,
      trusted: status.trusted === true,
      app: status.app,
    };
    let activeControlListener: ((state: ControlState) => void) | undefined;
    let stopStatusWatch: (() => void) | undefined;
    const cleanupStatusWatch = () => {
      activeControlListener = undefined;
      stopStatusWatch?.();
      stopStatusWatch = undefined;
    };
    if (typeof app.watchStatus === "function") {
      stopStatusWatch = app.watchStatus((next) => {
        latestControlState = {
          available: true,
          trusted: next.trusted === true,
          app: next.app,
        };
        activeControlListener?.(latestControlState);
      });
    }
    const mine = {
      id,
      taken: () => {
        cleanupStatusWatch();
        if (this.video === mine) this.video = undefined;
        app.endNativeVideo(id);
        viewer.refuse(SCREEN_TAKEN);
      },
    };
    this.video = mine;
    const relay = await lending;
    if (viewer.closed() || this.video !== mine) {
      cleanupStatusWatch();
      if (this.video === mine) this.video = undefined;
      return "refused";
    }
    const turnServers = this.servers(relay);
    const relayKbps = relay?.maxKbps;
    viewer.tell({
      native: {
        t: "config",
        turnServers,
        ...(relayKbps ? { relayKbps } : {}),
        ...(fastRelay ? { fastRelay: true } : {}),
      },
    });
    const nativeOfferPayload: NativeVideoOffer = {
      ...offerPayload,
      ...(turnServers.length ? { turnServers } : {}),
      ...(relayKbps ? { relayKbps } : {}),
    };
    let everConnected = false;
    let lastStats = 0;
    try {
      await app.offerNativeVideo(id, nativeOfferPayload, (message) => {
        if (this.video !== mine) return;
        const kind = String(message.t);
        if (kind === "gone") {
          cleanupStatusWatch();
          this.log("[screen] macOS native UDP transport ended: LinkShell.app went");
          viewer.lost();
        } else if (kind === "native.state") {
          const st = String(message.state ?? "");
          if (st === "connected") {
            everConnected = true;
            this.log("[screen] macOS native Rust UDP screen transport connected");
          }
          if (st === "failed" && !everConnected) {
            viewer.nativeOff?.();
            viewer.tell({ native: { t: "off", reason: typeof message.reason === "string" ? message.reason : "native_failed" } });
            return;
          }
          if (st === "failed" || st === "disconnected") {
            viewer.lost();
            return;
          }
          const { v: _viewer, t: _kind, ...rest } = message;
          viewer.tell({ native: { ...rest, t: "state" } });
        } else if (kind === "native.path") {
          viewer.path(message.relayed === true);
        } else if (kind === "native.activity") {
          viewer.activity();
        } else if (kind === "native.candidate" && typeof message.candidate === "string" && message.candidate.length > 0) {
          const { v: _viewer, t: _kind, ...rest } = message;
          viewer.tell({ native: { ...rest, t: "candidate" } });
        } else if (kind === "mic.status") {
          viewer.tell({ mic: normalizeMicStatus(message) });
        } else if (kind === "native.offer") {
          const { v: _viewer, t: _kind, ...rest } = message;
          viewer.tell({
            native: {
              ...rest,
              ...(turnServers.length ? { turnServers } : {}),
              ...(relayKbps ? { relayKbps } : {}),
              ...(fastRelay ? { fastRelay: true } : {}),
              t: "offer",
            },
          });
        } else if (kind === "native.stats" && diagnostics && Date.now() - lastStats >= 5000) {
          lastStats = Date.now();
          const { v: _viewer, t: _kind, ...rest } = message;
          viewer.tell({ native: { ...rest, t: "stats" } });
        }
      });
    } catch (error) {
      cleanupStatusWatch();
      if (this.video === mine) this.video = undefined;
      throw error;
    }
    if (viewer.closed() || this.video !== mine) {
      cleanupStatusWatch();
      app.endNativeVideo(id);
      if (this.video === mine) this.video = undefined;
      return "refused";
    }
    return {
      id,
      native: true,
      reconfigure: status.videoReconfigure === true,
      keys: status.keys === true,
      configure: (configuration) => app.configureNativeVideo(id, configuration),
      signal: (message) => app.signal(id, message),
      setAudio: (enabled) => app.setNativeAudio(id, enabled),
      ...(status.mic === true && typeof app.setNativeMic === "function"
        ? {
            setMic: (enabled: boolean, autoSwitch?: boolean) => app.setNativeMic(id, enabled, autoSwitch),
            installMic: () => app.installMic(id),
            requestMicStatus: () => app.requestMicStatus(id),
          }
        : {}),
      watchControl: (listener) => {
        const liveStatus = typeof app.currentStatus === "function" ? app.currentStatus() : undefined;
        if (liveStatus) {
          latestControlState = {
            available: true,
            trusted: liveStatus.trusted === true,
            app: liveStatus.app,
          };
        }
        activeControlListener = listener;
        listener(latestControlState);
        return () => {
          if (activeControlListener === listener) activeControlListener = undefined;
        };
      },
      promptControl: () => {
        void app.ask().catch(() => {});
      },
      end: () => {
        cleanupStatusWatch();
        app.endNativeVideo(id);
      },
    };
  }

  /**
   * Has the app offer the screen to this viewer as a video track. False when it can't (no app, an
   * app without the media engine): the picture then goes down the socket.
   */
  private async offerVideo(screen: number, maxWidth: number | undefined, maxFps: number | undefined, diagnostics: boolean, codec: "hevc" | undefined, turn: boolean, viewer: VideoViewer): Promise<HostVideoSession | "refused" | undefined> {
    if (process.platform === "win32" && process.env.LINKSHELL_SCREEN_VIDEO !== "off") {
      if (!windowsScreenSharingEnabled()) {
        viewer.refuse(WINDOWS_SHARING_DISABLED_MESSAGE);
        return "refused";
      }
      const nativeEngine = windowsMediaEngine(this.log);
      if (nativeEngine) {
        const lending = turn ? this.lendRelay() : undefined;
        const status = await nativeEngine.status().catch((error: unknown) => {
          this.log(`[screen] native Windows media engine unavailable: ${String(error)}`);
          return undefined;
        });
        if (status?.video) {
          if (viewer.closed()) return "refused";
          viewer.claim();
          this.video?.taken();
          const holder = this.holder;
          if (holder) {
            this.holder = undefined; holder.end(); holder.on.exit(SCREEN_TAKEN);
            await captureReleased(holder);
          }
          if (viewer.closed()) return "refused";
          const id = `win-video-${randomBytes(6).toString("hex")}`;
          const mine = {
            id,
            taken: () => {
              if (this.video === mine) this.video = undefined;
              nativeEngine.endVideo(id);
              viewer.refuse(SCREEN_TAKEN);
            },
          };
          this.video = mine;
          let reached: unknown;
          let lastStats = 0;
          const relay = await lending;
          if (viewer.closed() || this.video !== mine) {
            if (this.video === mine) this.video = undefined;
            return "refused";
          }
          const iceServers = this.servers(relay);
          viewer.tell({ rtc: { t: "config", iceServers } });
          const fps = Number(process.env.LINKSHELL_SCREEN_FPS);
          await nativeEngine.offerVideo(id, {
            screen,
            iceServers,
            ...(relay?.maxKbps ? { relayKbps: relay.maxKbps } : {}),
            ...(fps >= 1 && fps <= 120 ? { fps } : {}),
            ...(maxWidth ? { maxWidth } : {}),
            ...(maxFps ? { maxFps } : {}),
            ...(codec ? { codec } : {}),
            ...(viewer.match ? { match: viewer.match } : {}),
            ...(viewer.audio ? { audio: true } : {}),
          }, (message) => {
            if (this.video !== mine) return;
            const kind = String(message.t);
            if (kind === "gone" || kind === "rtc.error") {
              this.log(`[screen] Windows video track ended: ${kind === "gone" ? "LinkShell.Media exited" : String(message.message)}`);
              viewer.lost();
            } else if (kind === "rtc.path") {
              viewer.path(message.relayed === true);
            } else if (kind === "rtc.activity") {
              viewer.activity();
            } else if (kind === "control.hint" && typeof message.message === "string" && message.message) {
              viewer.tell({ notice: message.message.slice(0, 400) });
            } else if (kind === "rtc.offer" || kind === "rtc.ice" || kind === "rtc.state" || (kind === "rtc.stats" && diagnostics && Date.now() - lastStats >= 5000)) {
              if (kind === "rtc.stats") lastStats = Date.now();
              if (kind === "rtc.state" && message.connection !== reached) {
                reached = message.connection;
                if (reached === "connected") this.log("[screen] Windows native libwebrtc video track connected");
              }
              const { v: _viewer, t: _kind, ...rest } = message;
              viewer.tell({ rtc: { ...rest, t: kind.slice(4) } });
            }
          });
          if (viewer.closed() || this.video !== mine) {
            nativeEngine.endVideo(id);
            if (this.video === mine) this.video = undefined;
            return "refused";
          }
          return {
            id,
            reconfigure: status.videoReconfigure === true,
            keys: status.keys === true,
            configure: configuration => nativeEngine.configureVideo(id, configuration),
            signal: message => nativeEngine.signal(id, message),
            setAudio: enabled => nativeEngine.setAudio(id, enabled),
            watchControl: (listener) => {
              listener({ available: true, trusted: true, app: "LinkShell" });
              return () => {};
            },
            sendInput: (message) => nativeEngine.sendVideoInput(id, message),
            end: () => nativeEngine.endVideo(id),
          };
        }
      }
      if (windowsMedia()) {
        // Legacy fallback path (used only when LinkShell.Media.exe is absent and explicit FFmpeg is provided).
        await windowsDisplays();
        return this.offerHostVideo(screen, maxWidth, maxFps, turn, viewer, { displaySize: s => this.displays.find(d => d.screen === s) });
      }
    }
    if (process.platform === "linux" && process.env.LINKSHELL_SCREEN_VIDEO !== "off") {
      const display = this.displays.find(d => d.screen === screen) ?? this.displays[0];
      // A wider picture than the display has would only raise the bit rate asked of the encoder.
      const widest = display?.w ? Math.min(maxWidth ?? display.w, display.w) : maxWidth;
      const linuxEngine = this.linuxNativeEngine();
      if (linuxEngine) {
        const status = await linuxEngine.status().catch(() => undefined);
        if (status?.video) {
          const nativeInput = Boolean(status.inputBackend && status.inputBackend !== "host");
          const session = await this.offerHostVideo(screen, widest, maxFps, turn, viewer, {
            platform: "Linux",
            encoder: status.encoder,
            keys: status.keys,
            nativeInput,
            displaySize: s => this.displays.find(d => d.screen === s) ?? display,
            nativeStream: (opts, callbacks) => linuxEngine.openStream(
              {
                screen: opts.screen,
                width: opts.width,
                fps: opts.fps,
                bitrate: opts.bitrate,
                profile: opts.baseline ? "baseline" : "main",
                audio: opts.audio,
              },
              callbacks,
            ),
          });
          if (typeof session === "object") {
            if (nativeInput) {
              const hostSession: HostVideoSession = session;
              hostSession.watchControl = (listener) => {
                listener({ available: true, trusted: true, app: status.inputBackend || status.app });
                return () => {};
              };
              if (session instanceof WindowsVideoSession) {
                hostSession.sendInput = (message) => session.sendNativeInput(message);
              }
            }
            return session;
          }
          if (session === "refused") return "refused";
        }
      }
      const prepared = await prepareLinuxVideo(s => this.displays.find(d => d.screen === s) ?? display, process.env, this.log);
      if (!prepared) return undefined;
      const session = await this.offerHostVideo(screen, widest, maxFps, turn, viewer, {
        ...prepared.deps,
        displaySize: s => this.displays.find(d => d.screen === s) ?? display,
      });
      if (typeof session !== "object") prepared.close();
      return session;
    }
    // LINKSHELL_SCREEN_VIDEO=off: every viewer gets the picture down the socket (to compare the two, or should the track ever misbehave).
    const app = process.platform === "darwin" && process.env.LINKSHELL_SCREEN_VIDEO !== "off" ? inputApp(this.log) : undefined;
    if (!app) return undefined;
    return this.offerAppVideo(app, screen, maxWidth, maxFps, diagnostics, codec, turn, viewer);
  }

  /** The picture as a video track this host sends itself (werift), from a capture process on this computer. */
  private async offerHostVideo(screen: number, maxWidth: number | undefined, maxFps: number | undefined, turn: boolean, viewer: VideoViewer, deps: WindowsVideoDeps): Promise<HostVideoSession | "refused" | undefined> {
    const lending = turn ? this.lendRelay() : undefined;
    if (viewer.closed()) return "refused";
    viewer.claim();
    this.video?.taken();
    const holder = this.holder;
    if (holder) {
      this.holder = undefined; holder.end(); holder.on.exit(SCREEN_TAKEN);
      await captureReleased(holder);
    }
    if (viewer.closed()) return "refused";
    const relay = await lending;
    if (viewer.closed()) return "refused";
    const iceServers = this.servers(relay);
    viewer.tell({ rtc: { t: "config", iceServers } });
    const session = new WindowsVideoSession(
      { screen, iceServers, maxWidth, maxFps, ...(viewer.audio ? { audio: true } : {}), ...(relay?.maxKbps ? { relayKbps: relay.maxKbps } : {}) },
      { tell: message => viewer.tell({ rtc: message }), input: viewer.input, lost: viewer.lost, log: this.log, path: viewer.path },
      deps,
    );
    const mine = { id: session.id, taken: () => {
      if (this.video === mine) this.video = undefined;
      session.end(); viewer.refuse(SCREEN_TAKEN);
    } };
    this.video = mine;
    const cancelled = setInterval(() => { if (viewer.closed()) session.end(); }, 100);
    try {
      await session.offer();
      if (viewer.closed() || this.video !== mine) {
        session.end();
        if (this.video === mine) this.video = undefined;
        return "refused";
      }
      return session;
    }
    catch (error) {
      session.end(); if (this.video === mine) this.video = undefined;
      this.log(`[screen] ${deps.platform ?? "Windows"} video could not start: ${String(error)}`);
      return undefined;
    } finally { clearInterval(cancelled); }
  }

  /** The picture as a video track LinkShell.app sends. */
  private async offerAppVideo(app: NonNullable<ReturnType<typeof inputApp>>, screen: number, maxWidth: number | undefined, maxFps: number | undefined, diagnostics: boolean, codec: "hevc" | undefined, turn: boolean, viewer: VideoViewer): Promise<HostVideoSession | "refused" | undefined> {
    const lending = turn ? this.lendRelay() : undefined;
    const status = await app.access(8000, { cachedMs: 5000 });
    if (!status.video) return undefined;
    if (!status.recording) {
      // Someone may be at the computer: the system's question, and its settings, come up there.
      void app.ask().catch(() => {});
      viewer.refuse(notAllowed(status.app));
      return "refused";
    }
    if (viewer.closed()) return "refused";
    // The latest viewer has the screen, whichever way the one before was getting it.
    viewer.claim();
    this.video?.taken();
    const holder = this.holder;
    if (holder) {
      holder.end();
      holder.on.exit(SCREEN_TAKEN);
      await captureReleased(holder);
      if (this.holder === holder) this.holder = undefined;
    }
    if (viewer.closed()) return "refused";
    const id = `video-${randomBytes(6).toString("hex")}`;
    const mine = {
      id,
      taken: () => {
        if (this.video === mine) this.video = undefined;
        app.endVideo(id);
        viewer.refuse(SCREEN_TAKEN);
      },
    };
    this.video = mine;
    let reached: unknown;
    let lastStats = 0;
    const relay = await lending;
    if (viewer.closed() || this.video !== mine) {
      if (this.video === mine) this.video = undefined;
      return "refused";
    }
    const iceServers = this.servers(relay);
    viewer.tell({ rtc: { t: "config", iceServers } });
    // LINKSHELL_SCREEN_FPS: another frame rate than the app's own choice, to try one out.
    const fps = Number(process.env.LINKSHELL_SCREEN_FPS);
    await app.offerVideo(id, { screen, iceServers, ...(relay?.maxKbps ? { relayKbps: relay.maxKbps } : {}), ...(fps >= 1 && fps <= 120 ? { fps } : {}), ...(maxWidth ? { maxWidth } : {}), ...(maxFps ? { maxFps } : {}), ...(codec ? { codec } : {}), ...(viewer.match ? { match: viewer.match } : {}), ...(viewer.audio ? { audio: true } : {}) }, (message) => {
      if (this.video !== mine) return;
      const kind = String(message.t);
      if (kind === "gone" || kind === "rtc.error") {
        this.log(`[screen] the video track ended: ${kind === "gone" ? "LinkShell.app went" : String(message.message)}`);
        viewer.lost();
      } else if (kind === "rtc.path") {
        viewer.path(message.relayed === true);
      } else if (kind === "rtc.activity") {
        viewer.activity();
      } else if (kind === "mic.status") {
        viewer.tell({ mic: normalizeMicStatus(message) });
      } else if (kind === "posted") {
        // A dry run: what the viewer's events, come to the app directly, would have done.
        this.log(`[screen] dry run: ${JSON.stringify(message)}`);
      } else if (kind === "rtc.offer" || kind === "rtc.ice" || kind === "rtc.state" || (kind === "rtc.stats" && diagnostics && Date.now() - lastStats >= 5000)) {
        if (kind === "rtc.stats") lastStats = Date.now();
        if (kind === "rtc.state" && message.connection !== reached) {
          reached = message.connection;
          if (reached === "connected") this.log("[screen] the picture is a video track, straight to the viewer");
        }
        const { v: _viewer, t: _kind, ...rest } = message;
        viewer.tell({ rtc: { ...rest, t: kind.slice(4) } });
      }
    });
    if (viewer.closed() || this.video !== mine) {
      app.endVideo(id);
      if (this.video === mine) this.video = undefined;
      return "refused";
    }
    return {
      id,
      reconfigure: status.videoReconfigure === true,
      keys: status.keys === true,
      configure: configuration => app.configureVideo(id, configuration),
      signal: message => app.signal(id, message),
      ...(typeof app.setAudio === "function" ? { setAudio: (enabled: boolean) => app.setAudio(id, enabled) } : {}),
      ...(status.mic === true && typeof app.setMic === "function"
        ? {
            setMic: (enabled: boolean, autoSwitch?: boolean) => app.setMic(id, enabled, autoSwitch),
            installMic: () => app.installMic(id),
            requestMicStatus: () => app.requestMicStatus(id),
          }
        : {}),
      end: () => app.endVideo(id),
    };
  }

  private stream(ws: WebSocket, display: number, relayed: boolean, wantsVideo: boolean, width: number | undefined, maxFps?: number, diagnostics = false, codec?: "hevc", turn = false, match?: ScreenMatch, audio = false, controlInit = false, wantsNative = false, chroma?: "auto" | "444" | "420", fastRelay = false): void {
    let shown = this.displays.find((entry) => entry.index === display) ?? this.displays[0];
    let desired: ScreenConfiguration = { display: shown?.index ?? 0, width: width ?? 1920, maxFps: maxFps === 30 || maxFps === 60 || maxFps === 120 ? maxFps : undefined, paused: false };
    let desiredAudio = audio;
    let audioPendingSync = false;
    let desiredMic = false;
    let desiredMicAutoSwitch = true;
    let micPendingSync = false;
    let closed = false;
    const live = () => !closed && ws.readyState === ws.OPEN;
    const tell = (message: object) => { if (live()) ws.send(JSON.stringify(message)); };
    let control: InputControl | undefined;
    let nativeControlStop: (() => void) | undefined;
    let lastControlState: unknown;
    let controlRequested = controlInit;
    let inputEnabled = false;
    let generationEnabled = false;
    let inputGeneration = 1;
    let appliedGeneration: number | undefined = 1;
    let revision = 0;
    let lastRequestId = -1;
    let desiredRequestId: number | undefined;
    let helperRequestId = 0;
    type Change = { configuration: ScreenConfiguration; revision: number; requestId?: number; generation?: number };
    let pending: Change | undefined;
    let configuring = false;
    let initialized = false;
    let canConfigure = false;
    let pausedExpiry: ReturnType<typeof setTimeout> | undefined;
    let running: Running | undefined;
    let captureGeneration = 0;
    let video: HostVideoSession | undefined;
    let nativeFallbackRequested = false;
    let nativeOffSent = false;
    let nativeOpening = false;
    const pendingNativeSignals: VideoSignal[] = [];
    let pendingNativeRelayed: boolean | undefined;
    let signals: Promise<void> = Promise.resolve();
    const windows = process.platform === "win32";
    const pacer = new Pacer(Date.now(), windows ? { maxInFlight: 3, behindMs: 280, caughtUpMs: 120, probeMs: 1500 } : {});
    const profileFor = (next: number, configuration: ScreenConfiguration): StreamProfile => ({
      ...fallbackProfile(next, configuration),
      ...(windows ? windowsProfile(next, configuration.width, configuration.maxFps) : {}),
    });
    let level = 0;
    let changing = false;
    let lighter = false;
    let askedForKey = 0;
    let wantsKey = true;
    // Only opt in for TURN-aware viewers. Older ones would retry another path on an idle end.
    const idleMs = turn ? screenIdleMs() : 0;
    let usedAt = Date.now();
    let videoRelayed = false;
    let nativeHelperRelayed = false;
    let nativeViewerRelayed = false;
    let nativePathPublished: boolean | undefined;
    const used = () => { usedAt = Date.now(); };
    const updateVideoPath = (through: boolean, transport: "native" | "rtc" = video?.native ? "native" : "rtc") => {
      if (through === videoRelayed) return;
      videoRelayed = through;
      if (through) used();
      const limit = idleMs ? `it is ended after ${Math.round(idleMs / 1000)} s unused` : "the idle limit is off";
      const label = transport === "native" ? "native UDP stream" : "video track";
      this.log(`[screen] the ${label} ${through ? `goes through a TURN relay: ${limit}` : "no longer goes through a relay"}`);
    };
    const updateNativePath = (source: "helper" | "viewer", relayedNow: boolean) => {
      if (source === "helper") nativeHelperRelayed = relayedNow;
      else nativeViewerRelayed = relayedNow;
      // Asymmetric TURN: either peer relaying through coturn costs relay traffic until BOTH report direct.
      const effectiveRelayed = nativeHelperRelayed || nativeViewerRelayed;
      updateVideoPath(effectiveRelayed, "native");
      // Forward only the helper's own path so viewers compute `localRelayed || remoteRelayed` with zero echo lag.
      if (source === "helper" && nativePathPublished !== nativeHelperRelayed) {
        nativePathPublished = nativeHelperRelayed;
        tell({ native: { t: "path", relayed: nativeHelperRelayed } });
      }
    };
    const costsRelay = () => (video ? videoRelayed : initialized && relayed);
    const idleCheck = idleMs ? setInterval(() => {
      if (!live() || desired.paused || !costsRelay() || Date.now() - usedAt < idleMs) return;
      this.log(`[screen] unused for ${Math.round(idleMs / 1000)} s on a relayed path (${video ? "TURN" : "the gateway"}): disconnected`);
      tell({ error: SCREEN_IDLE });
      dispose();
      ws.close(1000, "idle");
    }, Math.min(10_000, Math.max(1000, idleMs / 4))) : undefined;
    idleCheck?.unref();

    const stopControl = () => {
      inputEnabled = false;
      lastControlState = undefined;
      if (nativeControlStop) {
        nativeControlStop();
        nativeControlStop = undefined;
      }
      if (!control) return;
      control.stop();
      this.controls.delete(control);
      control = undefined;
    };
    const startControl = async (preparing = false, replayIfRunning = false) => {
      if (!live() || (!inputEnabled && !preparing) || desired.paused || !controlRequested) return;
      if (video?.native || video?.watchControl) {
        if (nativeControlStop) {
          if (replayIfRunning && lastControlState !== undefined) {
            tell({ control: lastControlState });
          }
          return;
        }
        const at = revision;
        const activeVideo = video;
        const publish = (state: ControlState) => {
          if (video === activeVideo && revision === at) {
            lastControlState = state;
            tell({ control: state });
          }
        };
        if (activeVideo.watchControl) {
          nativeControlStop = activeVideo.watchControl(publish);
        } else {
          publish({ available: true, trusted: true, app: "LinkShell" });
          nativeControlStop = () => {};
        }
        return;
      }
      if (control) {
        if (replayIfRunning && lastControlState !== undefined) {
          tell({ control: lastControlState });
        }
        return;
      }
      const at = revision;
      const created = new InputControl({
        // Readiness may arrive while the applied target is still being acknowledged; it is
        // safe to report permissions then, while the independent input gate stays closed.
        state: (state) => {
          if (control === created && revision === at) {
            lastControlState = state;
            tell({ control: state });
          }
        },
        cursor: (x, y) => { if (control === created && inputEnabled && !video?.cursor?.(x, y)) tell({ cursor: { x, y } }); },
        posted: (event) => this.log(`[screen] dry run: ${JSON.stringify(event)}`),
      }, this.log);
      control = created;
      this.controls.add(created);
      await created.start(shown?.screen ?? 0);
      if (!live() || control !== created || revision !== at || (!inputEnabled && !preparing)) {
        created.stop();
        this.controls.delete(created);
      }
    };
    const stopRunning = () => {
      captureGeneration += 1;
      const stopped = running;
      running = undefined;
      stopped?.end();
      // ffmpeg can hold the recorder until SIGKILL; the next capture must wait for it.
      if (stopped && this.holder === stopped) void stopped.gone.then(() => { if (this.holder === stopped) this.holder = undefined; });
    };
    const endVideo = () => {
      if (!video) return;
      const ended = video;
      video = undefined;
      videoRelayed = false;
      nativeHelperRelayed = false;
      nativeViewerRelayed = false;
      nativePathPublished = undefined;
      if (nativeControlStop) {
        nativeControlStop();
        nativeControlStop = undefined;
        if (!control) lastControlState = undefined;
      }
      ended.end();
      if (this.video?.id === ended.id) this.video = undefined;
    };
    const expirePaused = () => {
      if (pausedExpiry) return;
      pausedExpiry = setTimeout(() => {
        pausedExpiry = undefined;
        if (live()) { dispose(); ws.close(1000, "screen retention expired"); }
      }, SCREEN_RETAIN_MS);
      pausedExpiry.unref();
    };
    const resumed = () => {
      if (pausedExpiry) clearTimeout(pausedExpiry);
      pausedExpiry = undefined;
    };
    // `keys`: the video path's input channels take physical keys and the middle button (Mac helper 0.1.49+).
    // Initial `generation`/`display`/`width`/`maxFps`/`paused` let updated clients adopt the initial
    // stream configuration in 0 extra RTTs while older clients still run `screen.configure` normally.
    const capabilities = () => tell({
      session: {
        t: "capabilities",
        version: 1,
        configure: canConfigure,
        pause: video ? !!(video.reconfigure || video.pause) : true,
        retainMs: SCREEN_RETAIN_MS,
        ...(canConfigure
          ? {
              generation: appliedGeneration,
              display: shown?.index ?? 0,
              width: desired.width,
              ...(desired.maxFps === undefined ? {} : { maxFps: desired.maxFps }),
              paused: desired.paused,
            }
          : {}),
        ...(video?.keys ? { keys: true } : {}),
      },
    });
    const failure = (error: unknown) => {
      if (!live()) return;
      this.log(`[screen] the capture did not start: ${String(error)}`);
      tell({ error: "屏幕捕获失败" });
      dispose();
      ws.close();
    };
    const askForKey = () => {
      if (!live() || desired.paused || configuring) return;
      const now = Date.now();
      if (!running?.key || now - askedForKey < 500 || !pacer.needsKey(now)) return;
      askedForKey = now;
      running.key();
    };
    let reminder: ReturnType<typeof setInterval> | undefined;
    const stopReminder = () => { if (reminder) clearInterval(reminder); reminder = undefined; };
    const startReminder = () => { if (!reminder) reminder = setInterval(askForKey, 500); };
    startReminder();
    const events: CaptureEvents = {
      frame: (unit, key, format) => {
        if (!live() || desired.paused) return;
        if (windows && ws.bufferedAmount > 256 * 1024) return;
        if (wantsKey && !key) return;
        wantsKey = false;
        const now = Date.now();
        const seq = pacer.next(key, now);
        if (seq !== undefined) {
          const head = Buffer.allocUnsafe(5);
          head[0] = (format === "jpeg" || windows) ? 2 : key ? 1 : 0;
          head.writeUInt32BE(seq >>> 0, 1);
          ws.send(Buffer.concat([head, unit]));
        } else askForKey();
        const advice = changing || configuring ? undefined : pacer.advice(now, level > 0, level < LADDER.length - 1);
        if (advice) void changeLevel(level + (advice === "down" ? 1 : -1));
      },
      resized: () => tell({ restart: true, level, lighter }),
      exit: (message) => { if (message) tell({ error: message }); dispose(); ws.close(); },
    };
    const begin = async (at: number, target: Capturable | undefined, configuration: ScreenConfiguration) => {
      const captureAt = ++captureGeneration;
      const wanted = () => live() && revision === at && captureGeneration === captureAt && !desired.paused && !video;
      const scoped: CaptureEvents = {
        frame: (unit, key, format) => { if (wanted()) events.frame(unit, key, format); },
        resized: () => { if (wanted()) events.resized?.(); },
        exit: (message) => { if (wanted()) events.exit(message); },
      };
      const started = await this.take(target?.screen ?? 0, level, scoped, wanted, profileFor(level, configuration));
      if (!wanted()) {
        if (this.holder === started) this.holder = undefined;
        started?.end();
      }
      else {
        running = started;
        if (started?.ready) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const size = await Promise.race([started.ready, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("屏幕捕获启动超时")), 15_000); timer.unref(); })]);
            if (wanted()) return size;
          } catch (error) { if (wanted()) throw error; }
          finally { if (timer) clearTimeout(timer); }
        }
      }
      return undefined;
    };
    const changeLevel = async (next: number) => {
      if (!live() || desired.paused || configuring || changing) return;
      changing = true;
      lighter = next > level;
      level = next;
      if (running?.change) {
        running.change(next, profileFor(next, desired));
        pacer.changed(Date.now());
      } else {
        stopRunning();
        tell({ restart: true, level, lighter });
        await begin(revision, shown, desired).catch(failure);
        pacer.restarted(Date.now());
      }
      changing = false;
    };
    const current = (change: Change) => live() && revision === change.revision;
    const drain = async () => {
      if (!initialized || configuring || !live()) return;
      configuring = true;
      try {
        while (pending && live()) {
          const change = pending;
          pending = undefined;
          const configuration = change.configuration;
          try {
            if (!canConfigure && change.requestId !== undefined) throw new Error("电脑上的屏幕组件不支持保留连接，请重新连接");
            // A monitor may have been unplugged since screen.start listed it, so refresh unless
            // screen.start just enumerated displays moments ago and still contains this display.
            const freshDisplays =
              this.displays.length > 0 &&
              this.displaysListedAt > 0 &&
              Date.now() - this.displaysListedAt < 2000 &&
              this.displays.some((entry) => entry.index === configuration.display);
            const displays = freshDisplays ? this.displays : await this.listDisplays();
            if (!current(change)) continue;
            this.displays = displays;
            if (!freshDisplays) this.displaysListedAt = displays.length ? Date.now() : 0;
            const target = displays.find((entry) => entry.index === configuration.display);
            if (!target) throw new Error("所选屏幕已不可用，请选择其他屏幕");
            let applied: VideoConfigured;
            if (video) {
              if (!video.reconfigure || !video.configure) {
                // Windows can pause its existing track, but target changes still reconnect.
                if (video.pause && change.requestId === undefined) {
                  video.pause(configuration.paused);
                  applied = { screen: target.screen, width: target.w ?? 0, height: target.h ?? 0, maxFps: configuration.maxFps ?? 60, paused: configuration.paused };
                } else {
                  if (configuration.paused) { dispose(); ws.close(); return; }
                  throw new Error("电脑上的屏幕组件不支持保留连接，请重新连接");
                }
              } else applied = await video.configure({
                requestId: ++helperRequestId, screen: target.screen, maxWidth: configuration.width,
                ...(configuration.maxFps === undefined ? {} : { maxFps: configuration.maxFps }), paused: configuration.paused,
                ...(change.generation === undefined ? {} : { inputGeneration: change.generation }),
              });
              if (applied.screen !== target.screen || applied.paused !== configuration.paused || (change.generation !== undefined && applied.generation !== change.generation)) {
                throw new Error("电脑返回的屏幕设置无效，请重试");
              }
            } else {
              const profile = profileFor(level, configuration);
              let size = !target.w || !target.h ? { width: 0, height: 0 } : fallbackSize(target, profile);
              let fps = profile.fps;
              if ((!size.width || !size.height) && change.requestId !== undefined) throw new Error("无法读取当前屏幕尺寸，请重新连接");
              stopRunning();
              if (!configuration.paused) {
                wantsKey = true;
                pacer.restarted(Date.now());
                tell({ restart: true, level, lighter: false });
                const started = await begin(change.revision, target, configuration);
                if (started) { size = started; fps = started.maxFps; }
              }
              applied = { screen: target.screen, ...size, maxFps: fps, paused: configuration.paused, generation: change.generation };
            }
            if (!current(change)) continue;
            shown = target;
            if (change.generation !== undefined) appliedGeneration = change.generation;
            if (!configuration.paused) await startControl(true);
            if (!current(change)) continue;
            inputEnabled = !configuration.paused;
            if (!configuration.paused) {
              resumed();
              startReminder();
              if (video?.native && videoRelayed) {
                video.signal({ t: "native.reprobe" });
              }
              if (audioPendingSync) {
                audioPendingSync = false;
                video?.setAudio?.(desiredAudio);
              }
              if (micPendingSync) {
                micPendingSync = false;
                video?.setMic?.(desiredMic, desiredMicAutoSwitch);
              }
            } else {
              desiredMic = false;
              micPendingSync = false;
              video?.setMic?.(false, desiredMicAutoSwitch);
            }
            if (change.requestId !== undefined) tell({ session: {
              t: "configured", requestId: change.requestId, display: target.index, width: applied.width, height: applied.height,
              maxFps: applied.maxFps, paused: applied.paused,
              ...(applied.generation === undefined ? {} : { generation: applied.generation }),
            } });
          } catch (error) {
            if (!current(change)) continue;
            stopControl();
            if (!video) stopRunning();
            this.log(`[screen] configuration failed: ${String(error)}`);
            if (change.requestId !== undefined) tell({ session: { t: "error", requestId: change.requestId, message: "屏幕设置未能应用，请重试" } });
            else if (configuration.paused) { dispose(); ws.close(); }
          }
        }
      } finally { configuring = false; }
    };
    const configure = (configuration: ScreenConfiguration, requestId?: number) => {
      desired = configuration;
      if (requestId !== undefined) { generationEnabled = true; desiredRequestId = requestId; }
      const at = ++revision;
      pending = { configuration, revision: at, requestId, ...(generationEnabled ? { generation: ++inputGeneration } : {}) };
      stopControl();
      if (configuration.paused) { stopReminder(); stopRunning(); expirePaused(); }
      void drain();
    };
    // Paused viewers still own a session; the latest viewer takes it over, but only once it is
    // about to take the capture or the video: one that fails before that mustn't end a healthy one.
    const claim = () => {
      for (const [previous, release] of this.viewers) {
        if (previous === ws) continue;
        if (previous.readyState === previous.OPEN) previous.send(JSON.stringify({ error: SCREEN_TAKEN }));
        release();
        previous.close();
      }
    };
    const startFallback = (reason: ScreenRtcOffReason = "rtc_unsupported_fallback") => {
      endVideo();
      if (!live()) return;
      claim();
      tell({ rtc: { t: "off", reason } });
      if (wantsNative && !nativeOffSent) {
        nativeOffSent = true;
        tell({ native: { t: "off", reason: "native_unavailable" } });
      }
      tell({ mic: UNSUPPORTED_MIC_STATUS });
      canConfigure = !!shown?.w && !!shown?.h;
      initialized = true;
      capabilities();
      if (pending || desiredRequestId !== undefined || desired.paused) {
        configure(desired, desiredRequestId);
      } else {
        const at = revision;
        void begin(at, shown, desired).then(() => {
          if (live() && revision === at && !desired.paused) { inputEnabled = true; void startControl(); }
        }).catch(failure);
      }
    };
    const fallBack = (reason: ScreenRtcOffReason = "rtc_unsupported_fallback") => { if (video) startFallback(reason); };

    const dispose = () => {
      if (closed) return;
      closed = true;
      if (idleCheck) clearInterval(idleCheck);
      revision += 1;
      pending = undefined;
      stopReminder();
      resumed();
      stopRunning();
      endVideo();
      stopControl();
      this.viewers.delete(ws);
      this.notifyViewersChanged();
      this.triggerDisconnectLockIfEnabled();
    };
    this.viewers.set(ws, dispose);
    this.notifyViewersChanged();
    ws.on("error", (error) => {
      this.log(`[screen] viewer socket error: ${error instanceof Error ? error.message : String(error)}`);
      dispose();
      try {
        ws.terminate();
      } catch {
        // Socket already gone.
      }
    });
    ws.on("close", dispose);
    ws.on("message", (data, binary) => {
      if (binary || !live()) return;
      let message: unknown;
      try { message = JSON.parse(String(data)); } catch { return; }
      const kind = (message as { t?: unknown } | null)?.t;
      // Anything the person watching does. Acknowledgements, clocks, keyframe requests and signalling are the viewer's own doing.
      if (typeof kind === "string" && !kind.startsWith("rtc.") && !kind.startsWith("native.") && !VIEWER_OWN.has(kind)) used();
      if (kind === "activity") return;
      if (kind === "screen.configure") {
        const parsed = screenConfiguration.safeParse(message);
        if (!parsed.success || !this.displays.some((entry) => entry.index === parsed.data.display)) {
          const requestId = (message as { requestId?: unknown }).requestId;
          tell({ session: { t: "error", ...(typeof requestId === "number" && Number.isSafeInteger(requestId) && requestId >= 0 ? { requestId } : {}), message: "屏幕设置无效，请检查屏幕、分辨率和帧率" } });
          return;
        }
        if (parsed.data.requestId <= lastRequestId) return;
        if (initialized && !canConfigure) {
          tell({ session: { t: "error", requestId: parsed.data.requestId, message: "电脑上的屏幕组件不支持保留连接，请重新连接" } });
          return;
        }
        lastRequestId = parsed.data.requestId;
        const { t: _type, requestId, ...configuration } = parsed.data;
        configure(configuration, requestId);
      } else if (kind === "hidden" || kind === "shown") {
        const paused = kind === "hidden";
        if (desired.paused !== paused) configure({ ...desired, paused });
      } else if (kind === "ack") pacer.ack(Number((message as { n?: unknown }).n), Date.now());
      else if (kind === "rtc.answer" || kind === "rtc.ice" || kind === "rtc.reprobe") {
        const signal = videoSignal.safeParse(message);
        if (!signal.success) return;
        const data = signal.data;
        if (data.t === "rtc.reprobe") {
          signals = signals.then(() => {
            const target = video;
            if (!target || target.native || !live()) return;
            target.signal(data);
          }).catch(() => {});
          return;
        }
        const needsMdns =
          data.t === "rtc.ice" &&
          (candidateAddress(data.candidate)?.toLowerCase().endsWith(".local") ?? false);
        if (needsMdns && data.t === "rtc.ice") {
          // Resolve .local mDNS host candidates concurrently so slow/missing mDNS never
          // head-of-line blocks rtc.answer or direct IP/srflx ICE candidates.
          const after = signals;
          const expected = video;
          const resolving = resolvedCandidate(data.candidate);
          void Promise.all([after, resolving]).then(([, candidate]) => {
            if (expected && video === expected && live()) expected.signal({ ...data, candidate });
          }).catch(() => {});
        } else {
          signals = signals.then(() => {
            const target = video;
            if (!target || !live()) return;
            target.signal(data);
          }).catch(() => {});
        }
      } else if (kind === "keyframe") {
        const now = Date.now();
        if (!desired.paused && !configuring && running?.key && now - askedForKey >= 500) { askedForKey = now; running.key(); }
      } else if (kind === "native.answer" || kind === "native.candidate" || kind === "native.reprobe") {
        const signal = videoSignal.safeParse(message);
        if (!signal.success || (signal.data.t !== "native.answer" && signal.data.t !== "native.candidate" && signal.data.t !== "native.reprobe")) return;
        const data = signal.data;
        if (nativeOpening && !video) {
          if (pendingNativeSignals.length < 64) pendingNativeSignals.push(data);
        } else {
          signals = signals.then(() => {
            const target = video;
            if (!target || !target.native || !live()) return;
            target.signal(data);
          }).catch(() => {});
        }
      } else if (kind === "native.path") {
        const relayedNow = (message as { relayed?: unknown }).relayed;
        if (typeof relayedNow === "boolean") {
          if (video?.native) {
            updateNativePath("viewer", relayedNow);
          } else if (nativeOpening) {
            pendingNativeRelayed = relayedNow;
          }
        }
      } else if (kind === "native.fallback") {
        const reason = typeof (message as { reason?: unknown }).reason === "string" ? (message as { reason: string }).reason.slice(0, 120) : "client_requested";
        this.log(`[screen] native UDP falling back to WebRTC on same socket (${reason})`);
        if (video?.native) {
          endVideo();
          startWebRtcOffer(true);
        } else {
          nativeFallbackRequested = true;
        }
      } else if (kind === "rtc.diagnosis") {
        const { reason, ice } = message as { reason?: unknown; ice?: unknown };
        this.log(`[screen] the video track was given up (${String(reason ?? "no reason").slice(0, 120)}): ${String(ice || "no ICE statistics").slice(0, 300)}`);
      } else if (kind === "rtc.failed") fallBack("negotiation_failed");
      else if (kind === "ping") tell({ pong: { n: (message as { n?: unknown }).n, at: (message as { at?: unknown }).at, now: Date.now() } });
      else if (kind === "measure") this.log(`[screen] measured: ${screenMeasurementLog(message)}`);
      else if (kind === "clipboard.write" || kind === "clipboard.read") {
        // A viewer in control can already type on this computer and press copy and paste: its
        // clipboard, as text, is no more than that. One that only watches gets neither.
        if (desired.paused || !inputEnabled) return tell({ clipboardResult: { ok: false, message: "需要先获得控制权限" } });
        void answerClipboard(message, this.clipboard).then((answer) => { if (live()) tell(answer); });
      }
      else if (kind === "screen.privacy") {
        if (desired.paused || !inputEnabled) return;
        const p = message as { curtain?: unknown; lockOnDisconnect?: unknown };
        const next = this.privacy({
          ...(typeof p.curtain === "boolean" ? { curtain: p.curtain } : {}),
          ...(typeof p.lockOnDisconnect === "boolean" ? { lockOnDisconnect: p.lockOnDisconnect } : {}),
        });
        tell({ privacy: next });
      }
      else if (kind === "audio") {
        const enabled = (message as { enabled?: unknown }).enabled === true;
        desiredAudio = enabled;
        if (!desired.paused && !configuring) {
          audioPendingSync = false;
          video?.setAudio?.(enabled);
        } else {
          audioPendingSync = true;
        }
      } else if (kind === "mic") {
        const raw = message as { enabled?: unknown; autoSwitch?: unknown };
        const enabled = raw.enabled === true;
        if (typeof raw.autoSwitch === "boolean") desiredMicAutoSwitch = raw.autoSwitch;
        desiredMic = enabled;
        if (!desired.paused && !configuring) {
          micPendingSync = false;
          if (video?.setMic) video.setMic(enabled, desiredMicAutoSwitch);
          else tell({ mic: UNSUPPORTED_MIC_STATUS });
        } else {
          micPendingSync = true;
        }
      } else if (kind === "mic.install") {
        if (video?.installMic) video.installMic();
        else tell({ mic: { ...UNSUPPORTED_MIC_STATUS, error: "当前电脑暂不支持虚拟麦克风驱动" } });
      } else if (kind === "mic.status") {
        if (video?.requestMicStatus) video.requestMicStatus();
        else tell({ mic: UNSUPPORTED_MIC_STATUS });
      } else if (kind === "control" && !desired.paused) {
        // Requesting control only records intent. Input still needs the applied generation,
        // and startup/configuration must finish before the helper can be joined.
        controlRequested = true;
        void startControl(false, true);
      }
      else if (
        !desired.paused &&
        inputEnabled &&
        ((!generationEnabled && (message as { screenGeneration?: unknown } | null)?.screenGeneration === undefined) ||
          (message as { screenGeneration?: unknown } | null)?.screenGeneration === appliedGeneration)
      ) {
        if (video?.native) {
          if (kind === "prompt") video.promptControl?.();
        } else if (video?.sendInput) {
          video.sendInput(message);
        } else {
          control?.send(message);
        }
      }
    });

    const startWebRtcOffer = (fromNativeFallback = false) => {
      let lostWhileOpening = false;
      void this.offerVideo(shown?.screen ?? 0, fromNativeFallback ? desired.width : width, fromNativeFallback ? desired.maxFps : maxFps, diagnostics, codec, turn, {
        match, ...(desiredAudio ? { audio: true } : {}), closed: () => !live(), claim, tell,
        refuse: (message) => { tell({ error: message }); dispose(); ws.close(); },
        lost: () => { if (video) fallBack("transport_disconnected"); else lostWhileOpening = true; },
        path: (through) => updateVideoPath(through, "rtc"),
        activity: used,
        input: message => {
          used();
          if (!live() || desired.paused || !inputEnabled) return;
          controlRequested = true;
          const at = revision;
          void startControl().then(() => { if (live() && revision === at && inputEnabled && !desired.paused) control?.send(message); });
        },
      }).then((offered) => {
        if (offered === "refused") return;
        if (!live()) { offered?.end(); return; }
        if (!offered) { startFallback("rtc_unsupported_fallback"); return; }
        video = offered;
        if (lostWhileOpening) { startFallback("transport_disconnected"); return; }
        if (!desired.paused && desiredAudio !== audio) video.setAudio?.(desiredAudio);
        if (video.setMic) {
          if (!desired.paused && (desiredMic || micPendingSync)) {
            micPendingSync = false;
            video.setMic(desiredMic, desiredMicAutoSwitch);
          } else {
            video.requestMicStatus?.();
          }
        } else {
          tell({ mic: UNSUPPORTED_MIC_STATUS });
        }
        initialized = true;
        canConfigure = offered.reconfigure === true;
        capabilities();
        if (pending) void drain();
        else { inputEnabled = true; void startControl(); }
      }).catch(failure);
    };

    if (wantsVideo) {
      if (wantsNative) {
        let lostWhileOpening = false;
        nativeOpening = true;
        void this.offerNativeVideo(shown?.screen ?? 0, width, maxFps, diagnostics, codec, chroma, turn, {
          match, ...(audio ? { audio: true } : {}), closed: () => !live(), claim, tell,
          refuse: (message) => { tell({ error: message }); dispose(); ws.close(); },
          lost: () => {
            if (video?.native) {
              endVideo();
              startWebRtcOffer(true);
            } else {
              lostWhileOpening = true;
            }
          },
          path: (through) => updateNativePath("helper", through),
          activity: used,
          input: () => {},
          nativeOff: () => { nativeOffSent = true; },
        }, fastRelay).then((offered) => {
          nativeOpening = false;
          const queuedSignals = pendingNativeSignals.splice(0);
          const queuedRelayed = pendingNativeRelayed;
          pendingNativeRelayed = undefined;
          if (offered === "refused") return;
          if (!live()) { offered?.end(); return; }
          if (!offered) { startWebRtcOffer(false); return; }
          video = offered;
          if (lostWhileOpening || nativeFallbackRequested) {
            endVideo();
            startWebRtcOffer(true);
            return;
          }
          if (queuedRelayed !== undefined) updateNativePath("viewer", queuedRelayed);
          for (const queued of queuedSignals) {
            signals = signals.then(() => {
              const target = video;
              if (!target || !target.native || !live()) return;
              target.signal(queued);
            }).catch(() => {});
          }
          if (!desired.paused && desiredAudio !== audio) video.setAudio?.(desiredAudio);
          if (video.setMic) {
            if (!desired.paused && (desiredMic || micPendingSync)) {
              micPendingSync = false;
              video.setMic(desiredMic, desiredMicAutoSwitch);
            } else {
              video.requestMicStatus?.();
            }
          } else {
            tell({ mic: UNSUPPORTED_MIC_STATUS });
          }
          initialized = true;
          canConfigure = offered.reconfigure === true;
          capabilities();
          if (pending) void drain();
          else { inputEnabled = true; void startControl(); }
        }).catch(() => {
          nativeOpening = false;
          pendingNativeSignals.length = 0;
          pendingNativeRelayed = undefined;
          if (live()) startWebRtcOffer(false);
        });
      } else {
        startWebRtcOffer(false);
      }
    } else startFallback("rtc_unsupported_fallback");
  }

  stop(): void {
    const hadViewers = this.viewers.size > 0;
    for (const [viewer, release] of this.viewers) { release(); viewer.close(1000, "host stopped"); }
    this.viewers.clear();
    if (hadViewers) this.notifyViewersChanged();
    // The host is going: there is no later to insist in.
    this.holder?.end();
    this.holder = undefined;
    this.video = undefined;
    for (const capture of this.captures) endCapture(capture, true);
    this.captures.clear();
    for (const control of this.controls) control.stop();
    this.controls.clear();
    closeInputApp();
    closeWindowsMediaEngine();
    this.linuxNative?.close();
    this.linuxNative = undefined;
    this.server?.close();
    this.server = undefined;
    this.listening = undefined;
  }
}
