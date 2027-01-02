import { describe, expect, it, vi } from "vitest";
import { ScreenDesktopUnlock } from "../src/screen-unlock.js";

describe("ScreenDesktopUnlock", () => {
  it("reports Windows lock state from LinkShell.Screen.exe --lock-state", async () => {
    const execCommand = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({ locked: true, canUnlock: true, platform: "win32" }),
      stderr: "",
    });
    const unlock = new ScreenDesktopUnlock({
      platform: "win32",
      getWindowsHelper: () => "C:\\Program Files\\LinkShell\\LinkShell.Screen.exe",
      execCommand,
    });

    await expect(unlock.lockState()).resolves.toEqual({
      locked: true,
      canUnlock: true,
      platform: "win32",
    });
    expect(execCommand).toHaveBeenCalledWith(
      "C:\\Program Files\\LinkShell\\LinkShell.Screen.exe",
      ["--lock-state"],
      expect.objectContaining({ windowsHide: true }),
    );
  });

  it("falls back cleanly when an older Windows helper does not support --lock-state", async () => {
    const unlock = new ScreenDesktopUnlock({
      platform: "win32",
      getWindowsHelper: () => "C:\\LinkShell.Screen.exe",
      execCommand: vi.fn().mockRejectedValue(new Error("unknown flag")),
    });

    await expect(unlock.lockState()).resolves.toEqual({
      locked: false,
      canUnlock: false,
      platform: "win32",
      reason: "unsupported",
    });
  });

  it("unlocks Windows via helper stdin runner and prevents concurrent unlock overlap", async () => {
    let releaseFirst!: (value: string) => void;
    const runWindowsUnlock = vi.fn().mockImplementation(
      () => new Promise<string>((resolve) => { releaseFirst = resolve; }),
    );
    const unlock = new ScreenDesktopUnlock({
      platform: "win32",
      getWindowsHelper: () => "C:\\LinkShell.Screen.exe",
      isWindowsSharingEnabled: () => true,
      runWindowsUnlock,
    });

    const first = unlock.unlockDesktop("my-secret-pin");
    const second = await unlock.unlockDesktop("my-secret-pin");
    expect(second).toEqual({ ok: false, unlocked: false, reason: "busy" });

    releaseFirst(JSON.stringify({ ok: true, unlocked: true }));
    await expect(first).resolves.toEqual({ ok: true, unlocked: true });
    expect(runWindowsUnlock).toHaveBeenCalledTimes(1);
    expect(runWindowsUnlock).toHaveBeenCalledWith("C:\\LinkShell.Screen.exe", "my-secret-pin", 12_000);
  });

  it("delegates macOS lockState and unlockDesktop to LinkShell.app helper", async () => {
    const macApp = {
      lockState: vi.fn().mockResolvedValue({ locked: true, canUnlock: true, platform: "darwin" }),
      unlockDesktop: vi.fn().mockResolvedValue({ ok: true, unlocked: true }),
    };
    const unlock = new ScreenDesktopUnlock({
      platform: "darwin",
      getMacApp: () => macApp,
    });

    await expect(unlock.lockState()).resolves.toEqual({
      locked: true,
      canUnlock: true,
      platform: "darwin",
    });
    await expect(unlock.unlockDesktop("mac-pass")).resolves.toEqual({
      ok: true,
      unlocked: true,
    });
    expect(macApp.unlockDesktop).toHaveBeenCalledWith("mac-pass", 10_000);
  });

  it("detects and unlocks Linux sessions via loginctl + input backend", async () => {
    let locked = true;
    const execCommand = vi.fn().mockImplementation(async () => ({
      stdout: locked ? "yes\n" : "no\n",
      stderr: "",
    }));
    const typeLinuxUnlock = vi.fn().mockImplementation(async () => {
      locked = false;
    });
    const unlock = new ScreenDesktopUnlock({
      platform: "linux",
      env: { XDG_SESSION_ID: "42" },
      execCommand,
      probeLinuxInput: async () => true,
      typeLinuxUnlock,
      sleep: async () => {},
    });

    await expect(unlock.lockState()).resolves.toEqual({
      locked: true,
      canUnlock: true,
      platform: "linux",
    });
    await expect(unlock.unlockDesktop("linux-pass")).resolves.toEqual({
      ok: true,
      unlocked: true,
    });
    expect(typeLinuxUnlock).toHaveBeenCalledWith("linux-pass");
  });
});
