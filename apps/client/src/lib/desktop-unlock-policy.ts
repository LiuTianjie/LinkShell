import type { ScreenLockState, ScreenUnlockDesktopResult } from "@linkshell/wire";

export type DeviceAuthKind =
  | "face_id"
  | "touch_id"
  | "face"
  | "fingerprint"
  | "iris"
  | "biometric"
  | "passcode"
  | "none";

/** Mirrors `expo-local-authentication` enum numeric values without importing native modules in pure logic. */
export const AUTH_TYPE_FINGERPRINT = 1;
export const AUTH_TYPE_FACIAL = 2;
export const AUTH_TYPE_IRIS = 3;

export const SECURITY_LEVEL_NONE = 0;
export const SECURITY_LEVEL_SECRET = 1;
export const SECURITY_LEVEL_BIOMETRIC_WEAK = 2;
export const SECURITY_LEVEL_BIOMETRIC_STRONG = 3;

/**
 * Resolves the active phone's configured unlock method purely from OS hardware & enrollment state.
 * Returns `"none"` when the phone has neither biometrics nor passcode/PIN/pattern configured
 * (in which case auto-unlock is disabled and the user must type the computer password manually).
 */
export function resolveDeviceAuthKind(params: {
  platform: string;
  enrolledLevel: number;
  hasHardware: boolean;
  isEnrolled: boolean;
  types: number[];
}): DeviceAuthKind {
  if (params.enrolledLevel === SECURITY_LEVEL_NONE) {
    return "none";
  }

  const hasBiometrics =
    params.hasHardware &&
    params.isEnrolled &&
    params.enrolledLevel >= SECURITY_LEVEL_BIOMETRIC_WEAK &&
    params.types.length > 0;

  if (hasBiometrics) {
    const hasFace = params.types.includes(AUTH_TYPE_FACIAL);
    const hasFinger = params.types.includes(AUTH_TYPE_FINGERPRINT);
    const hasIris = params.types.includes(AUTH_TYPE_IRIS);

    if (params.platform === "ios") {
      if (hasFace) return "face_id";
      if (hasFinger) return "touch_id";
    } else {
      const count = Number(hasFace) + Number(hasFinger) + Number(hasIris);
      if (count > 1) return "biometric";
      if (hasFinger) return "fingerprint";
      if (hasFace) return "face";
      if (hasIris) return "iris";
    }
  }

  return "passcode";
}

/**
 * Deterministic, collision-resistant SecureStore key (`^[A-Za-z0-9._-]+$`).
 * Encodes UTF-8 bytes as hex (hashed if over 180 chars) so any computer key maps safely.
 */
export function desktopUnlockSecretKey(computerKey: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < computerKey.length; i++) {
    const code = computerKey.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  const hex = bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
  if (hex.length <= 160) {
    return `desktop_unlock_v1_${hex}`;
  }
  // Dual 32-bit FNV-1a digest with different seeds for long keys.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (const b of bytes) {
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ b, 0x85ebca6b) >>> 0;
  }
  return `desktop_unlock_v1_${h1.toString(16).padStart(8, "0")}_${h2.toString(16).padStart(8, "0")}_${hex.slice(0, 64)}`;
}

export interface AutoPromptCheckParams {
  focused: boolean;
  foreground: boolean;
  online: boolean;
  pictureReady: boolean;
  hasFailure: boolean;
  deviceAuthKind: DeviceAuthKind;
  lockState: ScreenLockState | null;
  configured: boolean;
  autoPrompt: boolean;
  unlocking: boolean;
  promptedForLockEpisode: boolean;
  dismissedForLockEpisode: boolean;
}

/**
 * UU-Remote-style rule:
 * - If the computer is NOT locked, never prompt or show UI.
 * - If the phone has NO unlock method configured (`deviceAuthKind === "none"`), never auto-prompt (manual input only).
 * - If the computer IS on its OS lock screen, password is saved, auto-prompt is enabled, host can unlock,
 *   and phone has an unlock method configured, auto-trigger device auth once per lock episode.
 */
export function shouldAutoPromptDesktopUnlock(params: AutoPromptCheckParams): boolean {
  if (!params.focused || !params.foreground || !params.online || !params.pictureReady || params.hasFailure) {
    return false;
  }
  if (params.deviceAuthKind === "none") {
    return false;
  }
  if (!params.lockState?.locked || !params.lockState.canUnlock) {
    return false;
  }
  if (!params.configured || !params.autoPrompt) {
    return false;
  }
  if (params.unlocking || params.promptedForLockEpisode || params.dismissedForLockEpisode) {
    return false;
  }
  return true;
}

export function resolveDesktopUnlockPollInterval(params: {
  supported: boolean;
  focused: boolean;
  foreground: boolean;
  online: boolean;
  hasViewer: boolean;
  hasFailure: boolean;
  locked: boolean;
}): number | null {
  if (!params.supported || !params.focused || !params.foreground || !params.online || !params.hasViewer || params.hasFailure) {
    return null;
  }
  // Poll faster while locked so manual unlock dismisses the pill immediately.
  return params.locked ? 1500 : 3500;
}

export interface LocalizedCopy {
  zh: string;
  en: string;
  ja: string;
}

export function deviceAuthKindLabel(kind: DeviceAuthKind): LocalizedCopy {
  switch (kind) {
    case "face_id":
      return { zh: "面容 ID", en: "Face ID", ja: "Face ID" };
    case "touch_id":
      return { zh: "触控 ID", en: "Touch ID", ja: "Touch ID" };
    case "face":
      return { zh: "人脸识别", en: "Face Unlock", ja: "顔認証" };
    case "fingerprint":
      return { zh: "指纹", en: "Fingerprint", ja: "指紋認証" };
    case "iris":
      return { zh: "虹膜", en: "Iris", ja: "虹彩認証" };
    case "biometric":
      return { zh: "生物识别", en: "Biometrics", ja: "生体認証" };
    case "passcode":
      return { zh: "手机解锁方式", en: "Device Passcode", ja: "端末のロック解除" };
    case "none":
      return { zh: "未配置解锁方式", en: "No Device Lock", ja: "ロック未設定" };
  }
}

export function describeLockUnavailableReason(
  reason: ScreenLockState["reason"] | ScreenUnlockDesktopResult["reason"],
  platform: string | undefined,
): LocalizedCopy {
  if (reason === "windows_service_required") {
    return {
      zh: "电脑已锁屏，需在 Windows 端「设置 › 远程屏幕」开启「系统控制服务」才能远程解锁",
      en: "PC is locked. Enable System Control Service in Windows LinkShell Settings › Remote Screen to unlock remotely.",
      ja: "PC がロック中です。リモート解除には Windows 側で「システム制御サービス」を有効にしてください。",
    };
  }
  if (reason === "accessibility_required") {
    return {
      zh: "电脑已锁屏，请先在 Mac 端授予 LinkShell「辅助功能」权限",
      en: "Mac is locked. Grant Accessibility permission to LinkShell on the Mac first.",
      ja: "Mac がロック中です。先に Mac 側で LinkShell にアクセシビリティ権限を付与してください。",
    };
  }
  if (reason === "still_locked") {
    if (platform === "darwin") {
      return {
        zh: "未能自动解锁，密码可能不正确或受 macOS 锁屏安全限制",
        en: "Couldn't unlock automatically. Check the password or macOS lock-screen restrictions.",
        ja: "自動解除できませんでした。パスワード誤り、または macOS ロック画面の制限の可能性があります。",
      };
    }
    return {
      zh: "未能解锁电脑，请检查保存的开机密码是否正确",
      en: "Couldn't unlock the computer. Please check the saved login password.",
      ja: "ロックを解除できませんでした。保存したログインパスワードを確認してください。",
    };
  }
  if (reason === "input_unavailable") {
    return {
      zh: "电脑已锁屏，但当前系统缺少远程键盘输入组件",
      en: "Computer is locked, but no remote keyboard input backend is available.",
      ja: "コンピュータはロック中ですが、リモート入力バックエンドが利用できません。",
    };
  }
  return {
    zh: "解锁失败，请稍后重试或手动输入密码",
    en: "Unlock failed. Try again or type the password manually.",
    ja: "解除に失敗しました。再試行するか手動で入力してください。",
  };
}
