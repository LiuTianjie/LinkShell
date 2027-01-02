import * as LocalAuthentication from "expo-local-authentication";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { create } from "zustand";
import Storage from "@/lib/storage";
import {
  desktopUnlockSecretKey,
  resolveDeviceAuthKind,
  SECURITY_LEVEL_NONE,
  type DeviceAuthKind,
} from "./desktop-unlock-policy";

export type { DeviceAuthKind } from "./desktop-unlock-policy";

const META_STORAGE_KEY = "desktopUnlock.v1";

export interface DesktopUnlockMeta {
  configured: boolean;
  autoPrompt: boolean;
  updatedAt: number;
}

type MetaMap = Record<string, DesktopUnlockMeta>;

const secretOptions: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

function loadMetaMap(): MetaMap {
  try {
    const raw = Storage.getItemSync(META_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const clean: MetaMap = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const entry = value as Partial<DesktopUnlockMeta>;
      if (entry.configured === true) {
        clean[key] = {
          configured: true,
          autoPrompt: entry.autoPrompt !== false,
          updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : Date.now(),
        };
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function saveMetaMap(next: MetaMap): void {
  try {
    Storage.setItemSync(META_STORAGE_KEY, JSON.stringify(next));
  } catch {}
}

interface DesktopUnlockStoreState {
  entries: MetaMap;
  setEntry(computerKey: string, meta: DesktopUnlockMeta | null): void;
}

export const useDesktopUnlockStore = create<DesktopUnlockStoreState>((set) => ({
  entries: loadMetaMap(),
  setEntry: (computerKey, meta) =>
    set((state) => {
      const next = { ...state.entries };
      if (meta && meta.configured) next[computerKey] = meta;
      else delete next[computerKey];
      saveMetaMap(next);
      return { entries: next };
    }),
}));

const recentlyUnlockedAt = new Map<string, number>();

export function markDesktopJustUnlocked(computerKey: string): void {
  recentlyUnlockedAt.set(computerKey, Date.now());
}

export function consumeDesktopJustUnlocked(computerKey: string, maxAgeMs = 15_000): boolean {
  const ts = recentlyUnlockedAt.get(computerKey);
  if (ts === undefined) return false;
  recentlyUnlockedAt.delete(computerKey);
  return Date.now() - ts <= maxAgeMs;
}

export function getDesktopUnlockMeta(computerKey: string): DesktopUnlockMeta | undefined {
  return useDesktopUnlockStore.getState().entries[computerKey];
}

/**
 * Inspects whatever unlock method is actually configured on this phone:
 * iOS Face ID / Touch ID / Passcode, Android Fingerprint / Face / Iris / Biometrics / PIN / Pattern,
 * or `"none"` when the phone has no device lock configured at all.
 */
export async function detectDeviceAuthKind(): Promise<DeviceAuthKind> {
  try {
    const [enrolledLevel, hasHardware, isEnrolled, types] = await Promise.all([
      LocalAuthentication.getEnrolledLevelAsync(),
      LocalAuthentication.hasHardwareAsync(),
      LocalAuthentication.isEnrolledAsync(),
      LocalAuthentication.supportedAuthenticationTypesAsync(),
    ]);
    return resolveDeviceAuthKind({
      platform: Platform.OS,
      enrolledLevel,
      hasHardware,
      isEnrolled,
      types,
    });
  } catch {
    // Fail closed if the native LocalAuthentication module is unavailable.
    return "none";
  }
}

export type DeviceAuthResult =
  | { ok: true }
  | { ok: false; cancelled: boolean; notConfigured?: boolean; error?: string };

export async function authenticateForDesktopUnlock(options: {
  promptMessage: string;
  cancelLabel: string;
  fallbackLabel?: string;
}): Promise<DeviceAuthResult> {
  try {
    const enrolledLevel = await LocalAuthentication.getEnrolledLevelAsync();
    if (enrolledLevel === SECURITY_LEVEL_NONE) {
      return { ok: false, cancelled: false, notConfigured: true, error: "passcode_not_set" };
    }
    const result = await LocalAuthentication.authenticateAsync({
      promptMessage: options.promptMessage,
      cancelLabel: options.cancelLabel,
      fallbackLabel: options.fallbackLabel,
      disableDeviceFallback: false,
      biometricsSecurityLevel: "weak",
    });
    if (result.success) return { ok: true };
    const notConfigured =
      result.error === "passcode_not_set" ||
      result.error === "not_enrolled" ||
      result.error === "not_available";
    const cancelled =
      result.error === "user_cancel" ||
      result.error === "app_cancel" ||
      result.error === "system_cancel";
    return { ok: false, cancelled, notConfigured, error: result.error };
  } catch (error) {
    return {
      ok: false,
      cancelled: false,
      notConfigured: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Stores a computer's OS login password inside the device's hardware-backed Keychain / Keystore.
 * Password plaintext never leaves this phone except when explicitly unlocked via the phone's lock method.
 */
export async function saveDesktopUnlockPassword(
  computerKey: string,
  password: string,
  options?: { autoPrompt?: boolean },
): Promise<void> {
  const key = desktopUnlockSecretKey(computerKey);
  await SecureStore.setItemAsync(key, password, secretOptions);
  const existing = getDesktopUnlockMeta(computerKey);
  useDesktopUnlockStore.getState().setEntry(computerKey, {
    configured: true,
    autoPrompt: options?.autoPrompt ?? existing?.autoPrompt ?? true,
    updatedAt: Date.now(),
  });
}

export function setDesktopUnlockAutoPrompt(computerKey: string, autoPrompt: boolean): void {
  const existing = getDesktopUnlockMeta(computerKey);
  if (!existing?.configured) return;
  useDesktopUnlockStore.getState().setEntry(computerKey, {
    ...existing,
    autoPrompt,
    updatedAt: Date.now(),
  });
}

export async function clearDesktopUnlockPassword(computerKey: string): Promise<void> {
  const key = desktopUnlockSecretKey(computerKey);
  await SecureStore.deleteItemAsync(key, secretOptions).catch(() => {});
  useDesktopUnlockStore.getState().setEntry(computerKey, null);
}

/**
 * Authenticates the user with whatever unlock method is configured on this phone
 * (Face ID, Touch ID, Fingerprint, Face Unlock, Iris, or device passcode/PIN/pattern),
 * then retrieves the saved OS password. Refuses if the phone has no lock configured.
 */
export async function unlockAndReadDesktopPassword(
  computerKey: string,
  options: { promptMessage: string; cancelLabel: string; fallbackLabel?: string },
): Promise<
  | { ok: true; password: string }
  | { ok: false; cancelled: boolean; missing?: boolean; notConfigured?: boolean; error?: string }
> {
  const auth = await authenticateForDesktopUnlock(options);
  if (!auth.ok) {
    return { ok: false, cancelled: auth.cancelled, notConfigured: auth.notConfigured, error: auth.error };
  }
  const key = desktopUnlockSecretKey(computerKey);
  try {
    const password = await SecureStore.getItemAsync(key, secretOptions);
    if (!password) {
      // Keychain item was cleared (e.g. device restore); sync metadata so UI reflects reality.
      useDesktopUnlockStore.getState().setEntry(computerKey, null);
      return { ok: false, cancelled: false, missing: true };
    }
    return { ok: true, password };
  } catch (error) {
    return {
      ok: false,
      cancelled: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
