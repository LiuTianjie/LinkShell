import { describe, expect, it } from "vitest";
import {
  AUTH_TYPE_FACIAL,
  AUTH_TYPE_FINGERPRINT,
  AUTH_TYPE_IRIS,
  SECURITY_LEVEL_BIOMETRIC_STRONG,
  SECURITY_LEVEL_BIOMETRIC_WEAK,
  SECURITY_LEVEL_NONE,
  SECURITY_LEVEL_SECRET,
  describeLockUnavailableReason,
  desktopUnlockSecretKey,
  deviceAuthKindLabel,
  resolveDesktopUnlockPollInterval,
  resolveDeviceAuthKind,
  shouldAutoPromptDesktopUnlock,
} from "../src/lib/desktop-unlock-policy";

describe("desktop-unlock-policy", () => {
  it("resolves phone unlock kind per platform and returns 'none' when phone has no lock configured", () => {
    expect(
      resolveDeviceAuthKind({
        platform: "ios",
        enrolledLevel: SECURITY_LEVEL_NONE,
        hasHardware: true,
        isEnrolled: false,
        types: [AUTH_TYPE_FACIAL],
      }),
    ).toBe("none");

    expect(
      resolveDeviceAuthKind({
        platform: "ios",
        enrolledLevel: SECURITY_LEVEL_BIOMETRIC_STRONG,
        hasHardware: true,
        isEnrolled: true,
        types: [AUTH_TYPE_FACIAL],
      }),
    ).toBe("face_id");

    expect(
      resolveDeviceAuthKind({
        platform: "ios",
        enrolledLevel: SECURITY_LEVEL_BIOMETRIC_STRONG,
        hasHardware: true,
        isEnrolled: true,
        types: [AUTH_TYPE_FINGERPRINT],
      }),
    ).toBe("touch_id");

    expect(
      resolveDeviceAuthKind({
        platform: "android",
        enrolledLevel: SECURITY_LEVEL_BIOMETRIC_STRONG,
        hasHardware: true,
        isEnrolled: true,
        types: [AUTH_TYPE_FINGERPRINT],
      }),
    ).toBe("fingerprint");

    expect(
      resolveDeviceAuthKind({
        platform: "android",
        enrolledLevel: SECURITY_LEVEL_BIOMETRIC_WEAK,
        hasHardware: true,
        isEnrolled: true,
        types: [AUTH_TYPE_FACIAL],
      }),
    ).toBe("face");

    expect(
      resolveDeviceAuthKind({
        platform: "android",
        enrolledLevel: SECURITY_LEVEL_BIOMETRIC_STRONG,
        hasHardware: true,
        isEnrolled: true,
        types: [AUTH_TYPE_FINGERPRINT, AUTH_TYPE_FACIAL],
      }),
    ).toBe("biometric");

    expect(
      resolveDeviceAuthKind({
        platform: "android",
        enrolledLevel: SECURITY_LEVEL_BIOMETRIC_STRONG,
        hasHardware: true,
        isEnrolled: true,
        types: [AUTH_TYPE_IRIS],
      }),
    ).toBe("iris");

    expect(
      resolveDeviceAuthKind({
        platform: "android",
        enrolledLevel: SECURITY_LEVEL_SECRET,
        hasHardware: false,
        isEnrolled: false,
        types: [],
      }),
    ).toBe("passcode");
  });

  it("encodes arbitrary computer keys into valid SecureStore keys without collisions", () => {
    const a = desktopUnlockSecretKey("relay:wss://gateway.itool.tech:abc/123");
    const b = desktopUnlockSecretKey("relay:wss://gateway.itool.tech:abc/124");
    const longKey = `direct:ws://${"a".repeat(220)}.local:7878`;
    const c = desktopUnlockSecretKey(longKey);

    expect(a).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(b).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(c).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(a).not.toBe(b);
  });

  it("never auto-prompts when computer is unlocked or phone has no lock configured", () => {
    const base = {
      focused: true,
      foreground: true,
      online: true,
      pictureReady: true,
      hasFailure: false,
      deviceAuthKind: "face_id" as const,
      lockState: { locked: true, canUnlock: true, platform: "win32" },
      configured: true,
      autoPrompt: true,
      unlocking: false,
      promptedForLockEpisode: false,
      dismissedForLockEpisode: false,
    };

    expect(shouldAutoPromptDesktopUnlock({ ...base, lockState: { locked: false, canUnlock: true, platform: "win32" } })).toBe(false);
    expect(shouldAutoPromptDesktopUnlock({ ...base, deviceAuthKind: "none" })).toBe(false);
    expect(shouldAutoPromptDesktopUnlock({ ...base, deviceAuthKind: "passcode" })).toBe(true);
    expect(shouldAutoPromptDesktopUnlock({ ...base, deviceAuthKind: "fingerprint" })).toBe(true);
  });

  it("auto-prompts once when locked, visible, configured, and autoPrompt is enabled", () => {
    const base = {
      focused: true,
      foreground: true,
      online: true,
      pictureReady: true,
      hasFailure: false,
      deviceAuthKind: "biometric" as const,
      lockState: { locked: true, canUnlock: true, platform: "win32" as const },
      configured: true,
      autoPrompt: true,
      unlocking: false,
      promptedForLockEpisode: false,
      dismissedForLockEpisode: false,
    };

    expect(shouldAutoPromptDesktopUnlock(base)).toBe(true);
    expect(shouldAutoPromptDesktopUnlock({ ...base, pictureReady: false })).toBe(false);
    expect(shouldAutoPromptDesktopUnlock({ ...base, configured: false })).toBe(false);
    expect(shouldAutoPromptDesktopUnlock({ ...base, autoPrompt: false })).toBe(false);
    expect(shouldAutoPromptDesktopUnlock({ ...base, promptedForLockEpisode: true })).toBe(false);
    expect(shouldAutoPromptDesktopUnlock({ ...base, dismissedForLockEpisode: true })).toBe(false);
    expect(
      shouldAutoPromptDesktopUnlock({
        ...base,
        lockState: { locked: true, canUnlock: false, platform: "win32", reason: "windows_service_required" },
      }),
    ).toBe(false);
  });

  it("polls faster while locked and stops polling when unfocused or unsupported", () => {
    expect(
      resolveDesktopUnlockPollInterval({
        supported: true,
        focused: true,
        foreground: true,
        online: true,
        hasViewer: true,
        hasFailure: false,
        locked: true,
      }),
    ).toBe(1500);

    expect(
      resolveDesktopUnlockPollInterval({
        supported: true,
        focused: true,
        foreground: true,
        online: true,
        hasViewer: true,
        hasFailure: false,
        locked: false,
      }),
    ).toBe(3500);

    expect(
      resolveDesktopUnlockPollInterval({
        supported: false,
        focused: true,
        foreground: true,
        online: true,
        hasViewer: true,
        hasFailure: false,
        locked: false,
      }),
    ).toBeNull();
  });

  it("returns platform-specific messages and device auth labels", () => {
    expect(deviceAuthKindLabel("face_id").zh).toBe("面容 ID");
    expect(deviceAuthKindLabel("touch_id").zh).toBe("触控 ID");
    expect(deviceAuthKindLabel("fingerprint").zh).toBe("指纹");
    expect(deviceAuthKindLabel("face").zh).toBe("人脸识别");
    expect(deviceAuthKindLabel("biometric").zh).toBe("生物识别");
    expect(deviceAuthKindLabel("passcode").zh).toBe("手机解锁方式");
    expect(describeLockUnavailableReason("windows_service_required", "win32").zh).toContain("系统控制服务");
    expect(describeLockUnavailableReason("still_locked", "darwin").zh).toContain("macOS");
    expect(describeLockUnavailableReason("still_locked", "win32").zh).toContain("开机密码");
  });
});
