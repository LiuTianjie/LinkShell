import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { trackChild } from "./children.js";

export type KeepAwakeMode = "smart" | "always" | "off";

export interface KeepAwakeStatus {
  mode: KeepAwakeMode;
  active: boolean;
  reason?: string;
}

export interface KeepAwakeSignals {
  sessionActive?: boolean;
  goalActive?: boolean;
  screenActive?: boolean;
  remoteConnected?: boolean;
}

export interface KeepAwakeAssertion {
  release(): void;
  readonly alive: boolean;
}

export interface KeepAwakeExitInfo {
  permanent?: boolean;
  reason?: string;
}

export type SpawnAssertion = (
  platform: NodeJS.Platform,
  pid: number,
  onUnexpectedExit: (info?: KeepAwakeExitInfo) => void,
  log: (message: string) => void,
) => KeepAwakeAssertion | undefined;

// ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x00000001), intentionally omitting
// ES_DISPLAY_REQUIRED so the physical monitor still dims and sleeps normally.
export const WINDOWS_KEEP_AWAKE_SCRIPT = [
  "Add-Type -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);' -Name Power -Namespace LinkShell;",
  "[LinkShell.Power]::SetThreadExecutionState(0x80000001) | Out-Null;",
  "try { [Console]::In.ReadLine() | Out-Null } finally { [LinkShell.Power]::SetThreadExecutionState(0x80000000) | Out-Null }",
].join(" ");

export function isKeepAwakeMode(value: unknown): value is KeepAwakeMode {
  return value === "smart" || value === "always" || value === "off";
}

export function readKeepAwakeMode(home: string): KeepAwakeMode {
  try {
    const raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { keepAwake?: unknown };
    if (isKeepAwakeMode(raw.keepAwake)) return raw.keepAwake;
  } catch {
    // Missing or unreadable config defaults to smart on-demand keep-awake.
  }
  return "smart";
}

export function writeKeepAwakeMode(home: string, mode: KeepAwakeMode): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const target = join(home, "config.json");
  let existing: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(target, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      existing = parsed as Record<string, unknown>;
    }
  } catch {
    // Start a fresh config object when none exists yet.
  }
  const next = { ...existing, keepAwake: mode };
  const temporary = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    if (process.platform !== "win32") {
      try {
        chmodSync(temporary, 0o600);
      } catch {
        // Ignore chmod failure on exotic filesystems.
      }
    }
    renameSync(temporary, target);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Ignore temp cleanup failure.
    }
    throw error;
  }
}

export function keepAwakeCommand(platform: NodeJS.Platform, pid = process.pid): {
  command: string;
  args: string[];
  stdinPipe?: boolean;
} | undefined {
  if (platform === "darwin") {
    return { command: "/usr/bin/caffeinate", args: ["-i", "-w", String(pid)] };
  }
  if (platform === "linux") {
    // Hold open a piped stdin into `read` instead of `sleep infinity` so a
    // SIGKILLed host closes the pipe and immediately releases systemd-inhibit.
    return {
      command: "systemd-inhibit",
      args: ["--what=idle", "--who=LinkShell", "--why=Active coding session or remote connection", "--mode=block", "sh", "-c", "read _"],
      stdinPipe: true,
    };
  }
  if (platform === "win32") {
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", WINDOWS_KEEP_AWAKE_SCRIPT],
      stdinPipe: true,
    };
  }
  return undefined;
}

/**
 * Detects environments where Linux `systemd-inhibit` cannot work (Docker, WSL2 without systemd,
 * missing D-Bus session/logind) so KeepAwakeManager latches unavailable instead of spamming logs.
 */
export function isPermanentKeepAwakeExit(
  platform: NodeJS.Platform,
  code: number | null,
  stderr: string,
  lifetimeMs: number,
): boolean {
  if (platform !== "linux") return false;
  if (code === null || code === 0) return false;
  if (code === 127) return true;
  if (/d-?bus|connect to .*bus|systemd|not been booted|org\.freedesktop\.login1|failed to inhibit/i.test(stderr)) {
    return true;
  }
  return lifetimeMs < 2_000;
}

export const defaultSpawnAssertion: SpawnAssertion = (platform, pid, onUnexpectedExit, log) => {
  const spec = keepAwakeCommand(platform, pid);
  if (!spec) {
    onUnexpectedExit({ permanent: true, reason: `unsupported platform ${platform}` });
    return undefined;
  }
  const spawnedAt = Date.now();
  let child: ChildProcess;
  try {
    child = spawn(spec.command, spec.args, {
      stdio: spec.stdinPipe ? ["pipe", "ignore", platform === "linux" ? "pipe" : "ignore"] : "ignore",
      windowsHide: true,
    });
  } catch (error) {
    const permanent = (error as NodeJS.ErrnoException).code === "ENOENT";
    const reason = error instanceof Error ? error.message : String(error);
    log(`[keep-awake] failed to spawn ${spec.command}: ${reason}${permanent ? "; disabling keep-awake for this session" : ""}`);
    if (permanent) onUnexpectedExit({ permanent: true, reason });
    return undefined;
  }
  trackChild(child, "keep-awake", spec.command, spec.args, false);
  child.unref();
  let stderrBuf = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrBuf.length < 1024) stderrBuf = (stderrBuf + chunk.toString("utf8")).slice(0, 1024);
  });
  let released = false;
  let alive = true;
  const markGone = (info?: KeepAwakeExitInfo) => {
    if (!alive) return;
    alive = false;
    if (!released) onUnexpectedExit(info);
  };
  child.once("error", (error) => {
    const permanent = (error as NodeJS.ErrnoException).code === "ENOENT";
    log(`[keep-awake] ${spec.command} unavailable: ${error.message}${permanent ? "; disabling keep-awake for this session" : ""}`);
    markGone({ permanent, reason: error.message });
  });
  child.once("exit", (code) => {
    if (!released && isPermanentKeepAwakeExit(platform, code, stderrBuf, Date.now() - spawnedAt)) {
      const detail = stderrBuf.trim() || `exit ${code}`;
      log(`[keep-awake] ${spec.command} unavailable (${detail}); disabling keep-awake for this session`);
      markGone({ permanent: true, reason: detail });
      return;
    }
    markGone();
  });
  return {
    get alive() {
      return alive;
    },
    release() {
      if (released) return;
      released = true;
      alive = false;
      try {
        if (spec.stdinPipe && child.stdin && !child.stdin.destroyed) {
          child.stdin.end("\n");
        }
      } catch {
        // Ignore broken pipe on teardown.
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
    },
  };
};

export function demandReason(mode: KeepAwakeMode, signals: KeepAwakeSignals): string | undefined {
  if (mode === "off") return undefined;
  if (mode === "always") return "always";
  if (signals.sessionActive) return "session_active";
  if (signals.goalActive) return "goal_active";
  if (signals.screenActive) return "screen_active";
  if (signals.remoteConnected) return "remote_connected";
  return undefined;
}

export interface KeepAwakeManagerOptions {
  home: string;
  signals: () => KeepAwakeSignals;
  platform?: NodeJS.Platform;
  pid?: number;
  spawnAssertion?: SpawnAssertion;
  writeMode?: (home: string, mode: KeepAwakeMode) => void;
  onChange?: (status: KeepAwakeStatus) => void;
  log?: (message: string) => void;
}

/**
 * Holds an OS idle-sleep assertion on demand ("smart", default) or continuously
 * ("always"), allowing the physical display to sleep while keeping agents and
 * remote tunnels reachable.
 */
export class KeepAwakeManager {
  private mode: KeepAwakeMode;
  private assertion?: KeepAwakeAssertion;
  private currentReason?: string;
  private unavailable = false;
  private stopped = false;
  private readonly platform: NodeJS.Platform;
  private readonly pid: number;
  private readonly spawnAssertion: SpawnAssertion;
  private readonly writeMode: (home: string, mode: KeepAwakeMode) => void;
  private readonly log: (message: string) => void;

  constructor(private readonly options: KeepAwakeManagerOptions) {
    this.mode = readKeepAwakeMode(options.home);
    this.platform = options.platform ?? process.platform;
    this.pid = options.pid ?? process.pid;
    this.spawnAssertion = options.spawnAssertion ?? defaultSpawnAssertion;
    this.writeMode = options.writeMode ?? writeKeepAwakeMode;
    this.log = options.log ?? (() => {});
  }

  get isUnavailable(): boolean {
    return this.unavailable;
  }

  start(): void {
    this.stopped = false;
    this.reconcile();
  }

  setMode(mode?: KeepAwakeMode): KeepAwakeStatus {
    if (mode !== undefined) {
      this.mode = mode;
      // Persist explicit choice even when matching the default so config.json reflects it.
      this.writeMode(this.options.home, this.mode);
    }
    this.reconcile();
    return this.status();
  }

  reconcile(): void {
    if (this.stopped) return;
    const before = this.status();
    const reason = demandReason(this.mode, this.options.signals());
    this.currentReason = reason;
    if (reason) {
      if (!this.unavailable && !this.assertion?.alive) {
        this.assertion?.release();
        this.assertion = this.spawnAssertion(
          this.platform,
          this.pid,
          (info) => {
            if (info?.permanent) this.unavailable = true;
            this.assertion = undefined;
            this.options.onChange?.(this.status());
          },
          this.log,
        );
      }
    } else if (this.assertion) {
      this.assertion.release();
      this.assertion = undefined;
    }
    const after = this.status();
    if (before.mode !== after.mode || before.active !== after.active || before.reason !== after.reason) {
      this.options.onChange?.(after);
    }
  }

  status(): KeepAwakeStatus {
    const active = Boolean(this.assertion?.alive && this.currentReason);
    return {
      mode: this.mode,
      active,
      ...(this.currentReason ? { reason: this.currentReason } : {}),
    };
  }

  stop(): void {
    this.stopped = true;
    this.currentReason = undefined;
    if (this.assertion) {
      this.assertion.release();
      this.assertion = undefined;
    }
  }
}
