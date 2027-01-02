import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  screenLockStateSchema,
  screenUnlockDesktopResultSchema,
  type ScreenLockState,
  type ScreenUnlockDesktopResult,
} from "@linkshell/wire";
import { inputApp, type HelperApp } from "./input.js";
import { probeLinuxScreen } from "./linux-screen.js";
import { windowsHelper, windowsScreenSharingEnabled } from "./windows-screen.js";

const runExecFile = promisify(execFile);

export interface ScreenUnlockDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  getWindowsHelper?: () => string | undefined;
  isWindowsSharingEnabled?: () => boolean;
  getMacApp?: () => Pick<HelperApp, "lockState" | "unlockDesktop"> | undefined;
  execCommand?: (
    command: string,
    args: string[],
    options?: { timeout?: number; windowsHide?: boolean },
  ) => Promise<{ stdout: string; stderr: string }>;
  runWindowsUnlock?: (helper: string, password: string, timeoutMs: number) => Promise<string>;
  probeLinuxInput?: () => Promise<boolean>;
  typeLinuxUnlock?: (password: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function defaultRunWindowsUnlock(helper: string, password: string, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(helper, ["--unlock-desktop"], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(() => reject(new Error("Windows unlock helper timed out")));
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 16_384) stdout += chunk.toString("utf8");
    });
    child.on("error", (error) => finish(() => reject(error)));
    child.on("close", (code) => {
      if (stdout.trim()) finish(() => resolve(stdout.trim()));
      else finish(() => reject(new Error(`Windows unlock helper exited ${code ?? -1}`)));
    });
    child.stdin?.on("error", () => {});
    // Password travels only over stdin pipe (never argv, never logged).
    child.stdin?.end(`${JSON.stringify({ password })}\n`);
  });
}

async function queryLinuxLocked(
  env: NodeJS.ProcessEnv,
  execCommand: NonNullable<ScreenUnlockDeps["execCommand"]>,
): Promise<boolean> {
  const sessionId = env.XDG_SESSION_ID?.trim();
  if (sessionId) {
    try {
      const { stdout } = await execCommand("loginctl", ["show-session", sessionId, "-p", "LockedHint", "--value"], {
        timeout: 2000,
      });
      return stdout.trim().toLowerCase() === "yes";
    } catch {
      // Fall through to screensaver check.
    }
  }
  try {
    const { stdout } = await execCommand("xdg-screensaver", ["status"], { timeout: 2000 });
    return stdout.trim().toLowerCase() === "enabled";
  } catch {
    return false;
  }
}

function spawnStdinCommand(command: string, args: string[], stdinText: string, timeoutMs = 5_000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(() => reject(new Error(`${command} timed out`)));
    }, timeoutMs);
    timer.unref?.();
    child.on("error", (error) => finish(() => reject(error)));
    child.on("close", (code) => {
      if (code === 0) finish(resolve);
      else finish(() => reject(new Error(`${command} exited ${code ?? -1}`)));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdinText, "utf8");
  });
}

async function defaultTypeLinuxUnlock(password: string): Promise<void> {
  const probe = await probeLinuxScreen();
  const has = (cmd: string) =>
    runExecFile("which", [cmd], { encoding: "utf8", timeout: 1500 }).then(() => true, () => false);
  const runKey = (cmd: string, args: string[]) => runExecFile(cmd, args, { encoding: "utf8", timeout: 3000 });

  // Password is ONLY piped via stdin (never argv / /proc/<pid>/cmdline) and every step is awaited.
  if (probe.displayServer === "x11" && (await has("xdotool"))) {
    await runKey("xdotool", ["key", "--clearmodifiers", "ctrl+a"]).catch(() => {});
    await runKey("xdotool", ["key", "--clearmodifiers", "BackSpace"]).catch(() => {});
    await spawnStdinCommand("xdotool", ["type", "--clearmodifiers", "--delay", "0", "--file", "-"], password);
    await runKey("xdotool", ["key", "--clearmodifiers", "Return"]);
    return;
  }
  if (await has("ydotool")) {
    await runKey("ydotool", ["key", "29:1", "30:1", "30:0", "29:0"]).catch(() => {});
    await runKey("ydotool", ["key", "14:1", "14:0"]).catch(() => {});
    await spawnStdinCommand("ydotool", ["type", "--file", "-"], password);
    await runKey("ydotool", ["key", "28:1", "28:0"]);
    return;
  }
  if (await has("wtype")) {
    await runKey("wtype", ["-M", "ctrl", "a", "-m", "ctrl"]).catch(() => {});
    await runKey("wtype", ["-k", "BackSpace"]).catch(() => {});
    await spawnStdinCommand("wtype", ["-"], password);
    await runKey("wtype", ["-k", "Return"]);
    return;
  }
  if (await has("xdotool")) {
    await runKey("xdotool", ["key", "--clearmodifiers", "ctrl+a"]).catch(() => {});
    await runKey("xdotool", ["key", "--clearmodifiers", "BackSpace"]).catch(() => {});
    await spawnStdinCommand("xdotool", ["type", "--clearmodifiers", "--delay", "0", "--file", "-"], password);
    await runKey("xdotool", ["key", "--clearmodifiers", "Return"]);
    return;
  }
  throw new Error("No stdin-capable Linux input tool available for unlock");
}

export class ScreenDesktopUnlock {
  private unlocking = false;

  constructor(private readonly deps: ScreenUnlockDeps = {}) {}

  async lockState(): Promise<ScreenLockState> {
    const platform = this.deps.platform ?? process.platform;
    const execCommand =
      this.deps.execCommand ??
      ((command, args, options) => runExecFile(command, args, { encoding: "utf8", ...options }));

    if (platform === "win32") {
      const helper = (this.deps.getWindowsHelper ?? windowsHelper)();
      if (!helper) {
        return { locked: false, canUnlock: false, platform: "win32", reason: "unsupported" };
      }
      try {
        const { stdout } = await execCommand(helper, ["--lock-state"], { windowsHide: true, timeout: 3000 });
        const parsed = screenLockStateSchema.safeParse(JSON.parse(stdout.trim()));
        if (parsed.success) return parsed.data;
      } catch {
        // Older LinkShell.Screen.exe without --lock-state, or transient probe failure.
      }
      return { locked: false, canUnlock: false, platform: "win32", reason: "unsupported" };
    }

    if (platform === "darwin") {
      const app = this.deps.getMacApp ? this.deps.getMacApp() : inputApp(this.deps.log ?? (() => {}));
      if (!app) {
        return { locked: false, canUnlock: false, platform: "darwin", reason: "unsupported" };
      }
      try {
        return await app.lockState(3000);
      } catch {
        return { locked: false, canUnlock: false, platform: "darwin", reason: "unsupported" };
      }
    }

    if (platform === "linux") {
      const env = this.deps.env ?? process.env;
      const [locked, hasInput] = await Promise.all([
        queryLinuxLocked(env, execCommand),
        this.deps.probeLinuxInput
          ? this.deps.probeLinuxInput()
          : probeLinuxScreen().then((d) => d.control, () => false),
      ]);
      return {
        locked,
        canUnlock: hasInput,
        platform: "linux",
        ...(hasInput ? {} : { reason: "input_unavailable" as const }),
      };
    }

    return { locked: false, canUnlock: false, platform, reason: "unsupported" };
  }

  async unlockDesktop(password: string): Promise<ScreenUnlockDesktopResult> {
    if (!password || password.length > 256) {
      return { ok: false, unlocked: false, reason: "failed" };
    }
    if (this.unlocking) {
      return { ok: false, unlocked: false, reason: "busy" };
    }
    this.unlocking = true;
    try {
      const platform = this.deps.platform ?? process.platform;
      const sleep = this.deps.sleep ?? defaultSleep;

      if (platform === "win32") {
        const sharingEnabled = (this.deps.isWindowsSharingEnabled ?? windowsScreenSharingEnabled)();
        if (!sharingEnabled) {
          return {
            ok: false,
            unlocked: false,
            reason: "failed",
            message: "Windows 端未开启允许远程查看与控制",
          };
        }
        const helper = (this.deps.getWindowsHelper ?? windowsHelper)();
        if (!helper) {
          return { ok: false, unlocked: false, reason: "unsupported" };
        }
        try {
          const runUnlock = this.deps.runWindowsUnlock ?? defaultRunWindowsUnlock;
          const raw = await runUnlock(helper, password, 12_000);
          const parsed = screenUnlockDesktopResultSchema.safeParse(JSON.parse(raw));
          if (parsed.success) return parsed.data;
        } catch {
          return { ok: false, unlocked: false, reason: "failed" };
        }
        return { ok: false, unlocked: false, reason: "failed" };
      }

      if (platform === "darwin") {
        const app = this.deps.getMacApp ? this.deps.getMacApp() : inputApp(this.deps.log ?? (() => {}));
        if (!app) {
          return { ok: false, unlocked: false, reason: "unsupported" };
        }
        try {
          return await app.unlockDesktop(password, 10_000);
        } catch {
          return { ok: false, unlocked: false, reason: "failed" };
        }
      }

      if (platform === "linux") {
        const state = await this.lockState();
        if (!state.locked) {
          return { ok: true, unlocked: true, reason: "not_locked" };
        }
        if (!state.canUnlock) {
          return { ok: false, unlocked: false, reason: "input_unavailable" };
        }
        try {
          await (this.deps.typeLinuxUnlock ?? defaultTypeLinuxUnlock)(password);
          const deadline = Date.now() + 2500;
          while (Date.now() < deadline) {
            await sleep(200);
            const after = await this.lockState();
            if (!after.locked) return { ok: true, unlocked: true };
          }
          return { ok: true, unlocked: false, reason: "still_locked" };
        } catch {
          return { ok: false, unlocked: false, reason: "failed" };
        }
      }

      return { ok: false, unlocked: false, reason: "unsupported" };
    } finally {
      this.unlocking = false;
    }
  }
}
