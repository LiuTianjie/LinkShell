import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";

interface WindowsScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface WindowsNativeScreenEvent {
  id: string;
  type: "signal" | "status" | "error";
  message?: Record<string, unknown>;
  status?: Record<string, unknown>;
  error?: string;
  code?: string;
  recoverable?: boolean;
  fallbackImmediately?: boolean;
}

const FATAL_NATIVE_SCREEN_ERROR_CODES = new Set<string>([
  "transport_disconnected",
  "transport_timeout",
  "native_unavailable",
  "decoder_unsupported",
  "rtc_unsupported_fallback",
]);

export function isFatalWindowsNativeScreenError(event: WindowsNativeScreenEvent): boolean {
  if (event.fallbackImmediately === true) return true;
  if (event.recoverable === false) return true;
  return typeof event.code === "string" && FATAL_NATIVE_SCREEN_ERROR_CODES.has(event.code);
}

/** Extracts Win32 HWND integer string from Electron `BrowserWindow.getNativeWindowHandle()`. */
export function parseNativeHwnd(handle: Buffer): string | undefined {
  if (!Buffer.isBuffer(handle) || handle.length < 4) return undefined;
  const value = handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0));
  return value > 0n ? value.toString(10) : undefined;
}

export function scaleWindowsRect(rect: WindowsScreenRect, factor: number): WindowsScreenRect {
  const safeFactor = Number.isFinite(factor) && factor > 0 ? factor : 1;
  return {
    x: Math.round(rect.x * safeFactor),
    y: Math.round(rect.y * safeFactor),
    width: Math.max(0, Math.round(rect.width * safeFactor)),
    height: Math.max(0, Math.round(rect.height * safeFactor)),
  };
}

function isFiniteRect(raw: unknown): raw is WindowsScreenRect {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.x === "number" && Number.isFinite(r.x) &&
    typeof r.y === "number" && Number.isFinite(r.y) &&
    typeof r.width === "number" && Number.isFinite(r.width) &&
    typeof r.height === "number" && Number.isFinite(r.height)
  );
}

/**
 * Manages the standalone zero-WebRTC Windows native viewer (`LinkShell.Viewer.exe`:
 * Rust UDP transport + D3D11VA hardware decode + DXGI FlipDiscard/WaitableObject + RawInput),
 * translating Electron's `action: "screen"` IPC messages into newline-delimited JSON commands
 * and emitting the exact `linkshell-native-screen` event schema shared with macOS Metal.
 */
export class WindowsNativeScreenManager {
  private child?: ChildProcess;
  private activeId?: string;
  private ready = false;
  private visible = true;
  private pending: Record<string, unknown>[] = [];
  private startupTimer?: ReturnType<typeof setTimeout>;
  private onEvent?: (event: WindowsNativeScreenEvent) => void;
  private lastLayout?: {
    rect?: WindowsScreenRect;
    holes?: WindowsScreenRect[];
    overlayOpen?: boolean;
  };
  private lastScaleFactor = 0;

  constructor(
    private readonly spawnProcess: typeof spawn = spawn,
    private readonly fileExists: (path: string) => boolean = existsSync,
  ) {}

  get currentId(): string | undefined {
    return this.activeId;
  }

  start(
    handle: Buffer,
    viewerBinary: string | undefined,
    message: Record<string, unknown>,
    scaleFactor: number,
    onEvent: (event: WindowsNativeScreenEvent) => void,
  ): void {
    this.stop();
    const id = typeof message.id === "string" ? message.id : "";
    if (!id) return;

    const fail = (code: string, error: string, fallbackImmediately: boolean) => {
      onEvent({
        id,
        type: "error",
        code,
        recoverable: true,
        fallbackImmediately,
        error,
      });
    };

    if (!viewerBinary || !this.fileExists(viewerBinary)) {
      fail("native_unavailable", "未找到 Windows 原生 DXGI 画面组件，自动切换至兼容模式", true);
      return;
    }

    const parentHwnd = parseNativeHwnd(handle);
    if (!parentHwnd) {
      fail("native_unavailable", "无法读取窗口句柄，自动切换至兼容模式", true);
      return;
    }

    let child: ChildProcess;
    try {
      child = this.spawnProcess(viewerBinary, ["--parent-pid", String(process.pid)], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      fail(
        "native_unavailable",
        `启动 Windows 原生画面组件失败：${error instanceof Error ? error.message : String(error)}`,
        true,
      );
      return;
    }

    this.child = child;
    this.activeId = id;
    this.ready = false;
    this.pending = [];
    this.onEvent = onEvent;

    child.stdin?.on("error", () => {});
    if (child.stdout) {
      createInterface({ input: child.stdout }).on("line", (line) => {
        if (this.child !== child || this.activeId !== id) return;
        let parsed: Record<string, unknown>;
        try {
          const raw: unknown = JSON.parse(line);
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
          parsed = raw as Record<string, unknown>;
        } catch {
          return;
        }
        const type = parsed.type;
        if (type === "ready") {
          this.ready = true;
          this.clearStartupTimer();
          this.writeRaw({ type: "visible", enabled: this.visible });
          for (const queued of this.pending.splice(0)) {
            this.writeRaw(queued);
          }
          return;
        }
        if (type === "signal" || type === "status" || type === "error") {
          const event = { ...parsed, id } as WindowsNativeScreenEvent;
          if (type === "error" && isFatalWindowsNativeScreenError(event)) {
            const cb = this.onEvent;
            this.stop();
            cb?.(event);
          } else {
            this.onEvent?.(event);
          }
        }
      });
    }

    child.on("error", (error) => {
      if (this.child !== child || this.activeId !== id) return;
      const cb = this.onEvent;
      this.stop();
      cb?.({
        id,
        type: "error",
        code: "native_unavailable",
        recoverable: true,
        fallbackImmediately: true,
        error: `原生画面进程异常：${error.message}`,
      });
    });

    child.on("exit", () => {
      if (this.child !== child || this.activeId !== id) return;
      const cb = this.onEvent;
      const wasReady = this.ready;
      this.stop();
      cb?.({
        id,
        type: "error",
        code: wasReady ? "transport_disconnected" : "native_unavailable",
        recoverable: true,
        fallbackImmediately: !wasReady,
        error: wasReady ? "原生画面进程已退出，请重新连接" : "原生画面组件启动退出，正在切换至兼容模式",
      });
    });

    this.startupTimer = setTimeout(() => {
      if (this.child !== child || this.activeId !== id || this.ready) return;
      const cb = this.onEvent;
      this.stop();
      cb?.({
        id,
        type: "error",
        code: "native_unavailable",
        recoverable: true,
        fallbackImmediately: true,
        error: "原生画面组件启动超时，正在切换至兼容模式",
      });
    }, 6000);
    this.startupTimer.unref?.();

    const startPayload: Record<string, unknown> = {
      type: "start",
      parentHwnd,
      smooth: Boolean(message.smooth),
      preferH264: Boolean(message.preferH264),
      fullscreen: Boolean(message.fullscreen),
      audioMuted: Boolean(message.audioMuted),
      overlayOpen: Boolean(message.overlayOpen),
    };
    const rawRect = isFiniteRect(message.rect) ? { ...message.rect } : undefined;
    const rawHoles = Array.isArray(message.holes)
      ? message.holes.slice(0, 64).filter(isFiniteRect).map((hole) => ({ ...hole }))
      : undefined;
    this.lastLayout = {
      rect: rawRect,
      holes: rawHoles,
      overlayOpen: Boolean(message.overlayOpen),
    };
    this.lastScaleFactor = scaleFactor;
    if (rawRect) {
      startPayload.rect = scaleWindowsRect(rawRect, scaleFactor);
    }
    if (rawHoles) {
      startPayload.holes = rawHoles.map((hole) => scaleWindowsRect(hole, scaleFactor));
    }
    this.writeRaw(startPayload);
  }

  message(message: Record<string, unknown>, scaleFactor: number): void {
    const id = typeof message.id === "string" ? message.id : "";
    if (!id || id !== this.activeId || !this.child) return;
    const type = typeof message.type === "string" ? message.type : "";
    if (type === "stop") {
      this.stop();
      return;
    }

    const forward: Record<string, unknown> = { type };
    if (type === "layout") {
      const prev = this.lastLayout ?? {};
      const nextRect = isFiniteRect(message.rect) ? { ...message.rect } : undefined;
      const nextHoles = Array.isArray(message.holes)
        ? message.holes.slice(0, 64).filter(isFiniteRect).map((hole) => ({ ...hole }))
        : undefined;
      const nextOverlayOpen = "overlayOpen" in message ? Boolean(message.overlayOpen) : prev.overlayOpen;
      this.lastLayout = {
        rect: nextRect ?? prev.rect,
        holes: nextHoles ?? prev.holes,
        overlayOpen: nextOverlayOpen,
      };
      this.lastScaleFactor = scaleFactor;
      if (nextRect) forward.rect = scaleWindowsRect(nextRect, scaleFactor);
      if (nextHoles) {
        forward.holes = nextHoles.map((hole) => scaleWindowsRect(hole, scaleFactor));
      }
      if ("overlayOpen" in message) forward.overlayOpen = Boolean(message.overlayOpen);
    } else if (type === "control" || type === "fullscreen") {
      forward.enabled = Boolean(message.enabled);
    } else if (type === "pacing") {
      forward.smooth = Boolean(message.smooth);
    } else if (type === "audio" || type === "mute") {
      if ("muted" in message) forward.muted = Boolean(message.muted);
      if ("enabled" in message) forward.enabled = Boolean(message.enabled);
    } else if (type === "signal") {
      if (!message.message || typeof message.message !== "object") return;
      forward.message = message.message;
    } else {
      return;
    }

    if (this.ready) {
      this.writeRaw(forward);
    } else if (this.pending.length < 128) {
      this.pending.push(forward);
    }
  }

  /** Re-sends the cached CSS stage rect and cutout holes scaled for a new DPI/zoom factor. */
  updateScaleFactor(scaleFactor: number): void {
    if (!this.child || !this.activeId || !this.lastLayout) return;
    if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) return;
    if (Math.abs(scaleFactor - this.lastScaleFactor) < 1e-6) return;
    this.lastScaleFactor = scaleFactor;
    const forward: Record<string, unknown> = { type: "layout" };
    if (this.lastLayout.rect) {
      forward.rect = scaleWindowsRect(this.lastLayout.rect, scaleFactor);
    }
    if (this.lastLayout.holes) {
      forward.holes = this.lastLayout.holes.map((hole) => scaleWindowsRect(hole, scaleFactor));
    }
    if (this.lastLayout.overlayOpen !== undefined) {
      forward.overlayOpen = this.lastLayout.overlayOpen;
    }
    if (this.ready) {
      this.writeRaw(forward);
    } else if (this.pending.length < 128) {
      this.pending.push(forward);
    }
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (this.ready && this.child) {
      this.writeRaw({ type: "visible", enabled: visible });
    }
  }

  raise(): void {
    if (this.ready && this.child && this.visible) {
      this.writeRaw({ type: "raise" });
    }
  }

  stop(): void {
    this.clearStartupTimer();
    const prev = this.child;
    this.child = undefined;
    this.activeId = undefined;
    this.ready = false;
    this.pending = [];
    this.onEvent = undefined;
    this.lastLayout = undefined;
    this.lastScaleFactor = 0;
    if (!prev) return;
    try {
      if (prev.stdin && !prev.stdin.destroyed && prev.stdin.writable) {
        prev.stdin.write(`${JSON.stringify({ type: "stop" })}\n`);
        prev.stdin.end();
      }
    } catch {
      // Child already closed.
    }
    try {
      if (prev.exitCode === null) prev.kill();
    } catch {
      // Already exited.
    }
  }

  private clearStartupTimer(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
  }

  private writeRaw(payload: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return;
    try {
      stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Ignore broken pipe; exit handler cleans up.
    }
  }
}
