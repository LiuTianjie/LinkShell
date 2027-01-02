import {
  liveActivityContent,
  watchCommandSchema,
  watchSnapshotContent,
  type LiveActivityAction,
  type LiveActivityPayload,
  type WatchCommand,
  type WatchSnapshot,
} from "@linkshell/wire";
import { requireNativeView, requireOptionalNativeModule } from "expo";
import { useEffect, useRef } from "react";
import { Platform, View, type LayoutChangeEvent, type NativeSyntheticEvent, type ViewProps } from "react-native";

export interface DivisionRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  active: boolean;
}

export interface LayoutMetrics {
  revision?: string;
  width: number;
  height: number;
  insets: { top: number; right: number; bottom: number; left: number };
  divisions: DivisionRegion[];
  occlusions: DivisionRegion[];
}

interface Props extends ViewProps {
  revision: string;
  onMetrics: (event: NativeSyntheticEvent<LayoutMetrics>) => void;
}

export interface ShortcutItemInput {
  id: string;
  title: string;
  subtitle?: string;
  icon?: string;
  href: string;
}

export type { LiveActivityPayload, LiveActivityAction } from "@linkshell/wire";

interface NativeLiveActivityRegistration { activityId: string; computerKey: string; token: string }

export interface NativeLiveActivityInfo {
  activityId: string;
  computerKey: string;
  computerName: string;
  token?: string;
  remoteReady: boolean;
  createdAt: number;
  activityState: "active" | "stale" | "dismissed" | "ended";
}

interface ReplacementLiveActivityResult {
  activityId: string;
  computerKey: string;
  token?: string;
  createdAt: number;
}

export interface AndroidNotificationActionInput {
  id: string;
  label: string;
  kind: "approve" | "deny" | "cancel" | "open";
  computerKey?: string;
  sessionId?: string;
  requestId?: string;
  optionId?: string;
  deepLink?: string;
}

export interface NativeNotificationAction {
  id: string;
  actionId: string;
  kind: "approve" | "deny" | "cancel" | "open";
  computerKey?: string;
  sessionId?: string;
  requestId?: string;
  optionId?: string;
  deepLink?: string;
  createdAt: number;
}

export interface LocalApprovalNotificationPayload {
  id: string;
  title: string;
  body: string;
  computerKey: string;
  sessionId: string;
  requestId: string;
  approveOptionId?: string;
  denyOptionId?: string;
  deepLink?: string;
}

export interface DiscoveredLanHost {
  name: string;
  host: string;
  port: number;
  machineId?: string;
  fingerprint?: string;
  displayName?: string;
}

export interface AndroidStatusNotificationPayload {
  active: boolean;
  title?: string;
  subtitle?: string;
  computerName?: string;
  deepLink?: string;
  urgent?: boolean;
  ongoing?: boolean;
  actions?: AndroidNotificationActionInput[];
  foregroundService?: boolean;
}

export interface NativeWatchStatus {
  supported: boolean;
  activated?: boolean;
  paired: boolean;
  installed: boolean;
  reachable: boolean;
  /** True when the Apple Watch is running in standalone independent mode (no companion streaming needed). */
  independent?: boolean;
}

interface NativeNetworkPathEvent {
  status: "satisfied" | "unsatisfied" | "requiresConnection" | string;
  interface: "wifi" | "cellular" | "wired" | "other" | "none" | string;
  isExpensive?: boolean;
  isConstrained?: boolean;
}

export interface ComposerPastedImage {
  uri: string;
  mimeType?: string;
  fileName?: string;
}

interface NativeLayoutModuleType {
  setAppLanguage?: (locale: string | null) => Promise<void>;
  setComposerImagePasteEnabled?: (enabled: boolean) => Promise<void>;
  requestLandscape?: () => Promise<void>;
  clearOrientationRequest?: () => Promise<void>;
  requestAndroidLayoutMetrics?: () => Promise<LayoutMetrics | null>;
  dictationAsset?: (name: string, action: number) => Promise<number>;
  startDictation?: (id: string, language: string, hints: string, processing: string) => Promise<{ ok: boolean; reason?: string }>;
  stopDictation?: (id: string) => Promise<{ text: string }>;
  cancelDictation?: (id: string) => Promise<void>;
  speakText?: (text: string, localeId?: string | null) => Promise<void>;
  stopSpeaking?: () => Promise<void>;
  ensureNotificationPermission?: () => Promise<boolean>;
  syncStatusNotification?: (payload: AndroidStatusNotificationPayload) => Promise<boolean>;
  cancelStatusNotification?: () => Promise<void>;
  pendingNotificationActionId?: () => Promise<string | null>;
  consumeNotificationAction?: (id: string) => Promise<NativeNotificationAction | null>;
  syncLocalApprovalNotification?: (payload: LocalApprovalNotificationPayload) => Promise<boolean>;
  cancelLocalApprovalNotification?: (id: string) => Promise<void>;
  startLanDiscovery?: () => Promise<boolean>;
  stopLanDiscovery?: () => Promise<void>;
  getLanHosts?: () => Promise<DiscoveredLanHost[]>;
  setShortcutItems?: (items: ShortcutItemInput[]) => Promise<void>;
  isLiveActivityAvailable?: () => Promise<boolean>;
  syncLiveActivity?: (payload: LiveActivityPayload) => Promise<boolean>;
  endLiveActivity?: () => Promise<void>;
  endLiveActivityById?: (activityId: string) => Promise<void>;
  listLiveActivities?: () => Promise<NativeLiveActivityInfo[]>;
  createReplacementLiveActivity?: (oldActivityId: string) => Promise<ReplacementLiveActivityResult | null>;
  releaseLiveActivityRegistrationTask?: (activityId: string) => Promise<void>;
  consumeLiveActivityAction?: (id: string) => Promise<LiveActivityAction | null>;
  pendingLiveActivityActionId?: () => Promise<string | null>;
  liveActivityPushURL?: string;
  getLiveActivityPushRegistration?: () => Promise<NativeLiveActivityRegistration | null>;
  getLiveActivityPushRegistrations?: () => Promise<NativeLiveActivityRegistration[]>;
  getLiveActivityPushToStartToken?: () => Promise<string | null>;
  setLiveActivityPushToStartAuth?: (auth: { deviceId: string; grant: string; serviceUrl: string } | null) => Promise<void>;
  setLiveActivityPushReady?: (id: string) => Promise<void>;
  getWatchStatus?: () => Promise<NativeWatchStatus>;
  syncWatchSnapshot?: (payload: WatchSnapshot) => Promise<boolean>;
  pendingWatchCommandId?: () => Promise<string | null>;
  consumeWatchCommand?: (id: string) => Promise<unknown>;
  completeWatchCommand?: (id: string, ok: boolean, message?: string) => Promise<void>;
  addListener?: <T = unknown>(eventName: string, listener: (event: T) => void) => { remove: () => void };
}

const nativeLayout = requireOptionalNativeModule<NativeLayoutModuleType>("LinkLayout");
const NativeProbe = Platform.OS === "ios" && nativeLayout ? requireNativeView<Props>("LinkLayout") : null;

// The app's chosen language, for the few replies this module writes itself. Chinese until the app
// says otherwise, as `lib/locale-text.ts` is.
let appLanguage: "zh" | "en" | "ja" = "zh";

function moduleText(copy: { zh: string; en: string; ja: string }): string {
  return copy[appLanguage];
}

/**
 * Tells the native side the app's language: the Live Activity, notification buttons, speech errors
 * and the Watch reply text follow it. `null` when the app follows the system language.
 */
export function setNativeAppLanguage(locale: "zh" | "en" | "ja", followsSystem: boolean): Promise<void> {
  appLanguage = locale;
  return nativeLayout?.setAppLanguage?.(followsSystem ? null : locale).catch(() => {}) ?? Promise.resolve();
}

/** Enter wide once; subsequent physical rotations remain available. */
export function requestLandscape(): Promise<void> {
  return nativeLayout?.requestLandscape?.() ?? Promise.resolve();
}

/** Restore the presentation from before fullscreen, without locking future rotations. */
export function clearOrientationRequest(): Promise<void> {
  return nativeLayout?.clearOrientationRequest?.() ?? Promise.resolve();
}

export function dictationAsset(name: string, action: "check" | "install" | "remove") {
  return nativeLayout?.dictationAsset?.(name, { check: 0, install: 1, remove: 2 }[action]) ?? Promise.resolve(-1);
}

export function startNativeSpeech(id: string, language: string, hints: string, processing: string): Promise<{ ok: boolean; reason?: string }> {
  return nativeLayout?.startDictation?.(id, language, hints, processing) ?? Promise.resolve({ ok: false });
}

export async function stopNativeSpeech(id: string): Promise<{ text: string }> {
  if (!nativeLayout?.stopDictation) throw new Error(moduleText({ zh: "无法完成听写", en: "Couldn't finish dictation", ja: "音声入力を完了できません" }));
  return nativeLayout.stopDictation(id);
}

export function cancelNativeSpeech(id: string): Promise<void> {
  return nativeLayout?.cancelDictation?.(id) ?? Promise.resolve();
}

export function hasNativeSpeechSupport(): boolean {
  return !!(nativeLayout?.dictationAsset && nativeLayout.startDictation && nativeLayout.stopDictation && nativeLayout.cancelDictation);
}

export function speakNativeText(text: string, localeId?: string): Promise<void> {
  if (!text.trim()) return Promise.resolve();
  return nativeLayout?.speakText?.(text, localeId ?? null) ?? Promise.resolve();
}

export function stopNativeSpeaking(): Promise<void> {
  return nativeLayout?.stopSpeaking?.() ?? Promise.resolve();
}

export function ensureNativeNotificationPermission(): Promise<boolean> {
  if (Platform.OS !== "android") return Promise.resolve(true);
  return nativeLayout?.ensureNotificationPermission?.() ?? Promise.resolve(true);
}

export function syncNativeAndroidStatusNotification(payload: AndroidStatusNotificationPayload): Promise<boolean> {
  if (Platform.OS !== "android") return Promise.resolve(false);
  return nativeLayout?.syncStatusNotification?.(payload) ?? Promise.resolve(false);
}

export function cancelNativeAndroidStatusNotification(): Promise<void> {
  if (Platform.OS !== "android") return Promise.resolve();
  return nativeLayout?.cancelStatusNotification?.() ?? Promise.resolve();
}

export function subscribeNativeNetworkPathChange(listener: (event: NativeNetworkPathEvent) => void): () => void {
  if (Platform.OS !== "android" || !nativeLayout?.addListener) return () => {};
  try {
    const sub = nativeLayout.addListener("onNetworkPathChange", listener);
    return () => sub.remove();
  } catch {
    return () => {};
  }
}

export function pendingNativeNotificationActionId(): Promise<string | null> {
  return nativeLayout?.pendingNotificationActionId?.() ?? Promise.resolve(null);
}

export function consumeNativeNotificationAction(id: string): Promise<NativeNotificationAction | null> {
  return nativeLayout?.consumeNotificationAction?.(id) ?? Promise.resolve(null);
}

export function subscribeNativeNotificationActions(listener: (event: { id: string }) => void): () => void {
  if (!nativeLayout?.pendingNotificationActionId || !nativeLayout.addListener) return () => {};
  try {
    const sub = nativeLayout.addListener("onNotificationAction", listener);
    return () => sub.remove();
  } catch {
    return () => {};
  }
}

export function syncNativeLocalApprovalNotification(payload: LocalApprovalNotificationPayload): Promise<boolean> {
  return nativeLayout?.syncLocalApprovalNotification?.(payload) ?? Promise.resolve(false);
}

export function cancelNativeLocalApprovalNotification(id: string): Promise<void> {
  return nativeLayout?.cancelLocalApprovalNotification?.(id) ?? Promise.resolve();
}

let lanDiscoveryDesired = false;

export function hasNativeLanDiscovery(): boolean {
  return typeof nativeLayout?.startLanDiscovery === "function";
}

export function startNativeLanDiscovery(): Promise<boolean> {
  lanDiscoveryDesired = true;
  return nativeLayout?.startLanDiscovery?.() ?? Promise.resolve(false);
}

export function stopNativeLanDiscovery(): Promise<void> {
  lanDiscoveryDesired = false;
  return nativeLayout?.stopLanDiscovery?.() ?? Promise.resolve();
}

/** Restarts active mDNS browsing cleanly after Wi-Fi / 5G network path transitions. */
export async function restartNativeLanDiscovery(): Promise<boolean> {
  if (!lanDiscoveryDesired || !nativeLayout?.startLanDiscovery) return false;
  try {
    await nativeLayout.stopLanDiscovery?.();
  } catch {
    // Continue restart even if stopping an already-failed browser threw.
  }
  if (!lanDiscoveryDesired) return false;
  return nativeLayout.startLanDiscovery().catch(() => false);
}

export function getNativeLanHosts(): Promise<DiscoveredLanHost[]> {
  return nativeLayout?.getLanHosts?.() ?? Promise.resolve([]);
}

export function subscribeNativeLanHosts(listener: (event: { hosts: DiscoveredLanHost[] }) => void): () => void {
  if (!nativeLayout?.startLanDiscovery || !nativeLayout.addListener) return () => {};
  try {
    const sub = nativeLayout.addListener("onLanHosts", listener);
    return () => sub.remove();
  } catch {
    return () => {};
  }
}

export function subscribeNativeSpeech(id: string, handlers: {
  onResult?: (event: { text: string; isFinal: boolean }) => void;
  onLevel?: (event: { db: number; level: number }) => void;
  onError?: (event: { message: string }) => void;
}): () => void {
  if (!nativeLayout?.addListener || typeof nativeLayout?.startDictation !== "function") return () => {};
  const subs: { remove: () => void }[] = [];
  try {
    if (handlers.onResult) subs.push(nativeLayout.addListener("onSpeechResult", (event: { id: string } & { text: string; isFinal: boolean }) => {
      if (event.id === id) handlers.onResult?.(event);
    }));
    if (handlers.onLevel) subs.push(nativeLayout.addListener("onSpeechLevel", (event: { id: string } & { db: number; level: number }) => {
      if (event.id === id) handlers.onLevel?.(event);
    }));
    if (handlers.onError) subs.push(nativeLayout.addListener("onSpeechError", (event: { id: string } & { message: string }) => {
      if (event.id === id) handlers.onError?.(event);
    }));
  } catch {
    // Older native binary without speech events.
  }
  return () => {
    for (const sub of subs) sub.remove();
  };
}

export function setNativeShortcutItems(items: ShortcutItemInput[]): Promise<void> {
  return nativeLayout?.setShortcutItems?.(items) ?? Promise.resolve();
}

export function isNativeLiveActivityAvailable(): Promise<boolean> {
  return nativeLayout?.isLiveActivityAvailable?.() ?? Promise.resolve(false);
}

let activityWork: Promise<unknown> = Promise.resolve();
function serializeActivityWork<T>(work: () => Promise<T>): Promise<T> {
  const result = activityWork.then(work);
  activityWork = result.catch(() => {});
  return result;
}

export function syncNativeLiveActivity(payload: LiveActivityPayload & { online?: boolean }): Promise<boolean> {
  const bounded = payload.active ? { ...payload, ...liveActivityContent(payload) } : payload;
  // ActivityKit methods suspend. Serialize creation/end across rapid snapshots
  // so a late update cannot recreate an activity after logout or computer switch.
  return serializeActivityWork(() => nativeLayout?.syncLiveActivity?.(bounded) ?? Promise.resolve(false));
}

export const liveActivityPushURL = nativeLayout?.liveActivityPushURL || "";
function getNativeLiveActivityRegistration(): Promise<NativeLiveActivityRegistration | null> {
  return nativeLayout?.getLiveActivityPushRegistration?.() ?? Promise.resolve(null);
}
export async function getNativeLiveActivityRegistrations(): Promise<NativeLiveActivityRegistration[]> {
  if (nativeLayout?.getLiveActivityPushRegistrations) return nativeLayout.getLiveActivityPushRegistrations();
  const registration = await getNativeLiveActivityRegistration();
  return registration ? [registration] : [];
}
export function setNativeLiveActivityPushReady(id: string): Promise<void> {
  return nativeLayout?.setLiveActivityPushReady?.(id) ?? Promise.resolve();
}
export function listNativeLiveActivities(): Promise<NativeLiveActivityInfo[]> {
  return nativeLayout?.listLiveActivities?.() ?? Promise.resolve([]);
}
export function createReplacementNativeLiveActivity(oldActivityId: string): Promise<ReplacementLiveActivityResult | null> {
  return serializeActivityWork(
    () => nativeLayout?.createReplacementLiveActivity?.(oldActivityId) ?? Promise.resolve(null),
  );
}
export function endNativeLiveActivityById(activityId: string): Promise<void> {
  return serializeActivityWork(() => nativeLayout?.endLiveActivityById?.(activityId) ?? Promise.resolve());
}
export function releaseNativeLiveActivityRegistrationTask(activityId: string): Promise<void> {
  return nativeLayout?.releaseLiveActivityRegistrationTask?.(activityId) ?? Promise.resolve();
}
export function subscribeNativeLiveActivityTokens(listener: (event: { activityId?: string; ended?: boolean }) => void): () => void {
  if (!nativeLayout?.getLiveActivityPushRegistration || !nativeLayout.addListener) return () => {};
  const sub = nativeLayout.addListener("onLiveActivityPushToken", listener);
  return () => sub.remove();
}

export function getNativeLiveActivityPushToStartToken(): Promise<string | null> {
  return nativeLayout?.getLiveActivityPushToStartToken?.() ?? Promise.resolve(null);
}

export function setNativeLiveActivityPushToStartAuth(
  auth: { deviceId: string; grant: string; serviceUrl: string } | null,
): Promise<void> {
  return nativeLayout?.setLiveActivityPushToStartAuth?.(auth) ?? Promise.resolve();
}

export function subscribeNativeLiveActivityPushToStartToken(listener: (event: { token?: string }) => void): () => void {
  if (!nativeLayout?.getLiveActivityPushToStartToken || !nativeLayout.addListener) return () => {};
  try {
    const sub = nativeLayout.addListener("onLiveActivityPushToStartToken", listener);
    return () => sub.remove();
  } catch {
    return () => {};
  }
}

export function endNativeLiveActivity(): Promise<void> {
  return serializeActivityWork(() => nativeLayout?.endLiveActivity?.() ?? Promise.resolve());
}

export function consumeNativeLiveActivityAction(id: string): Promise<LiveActivityAction | null> {
  return nativeLayout?.consumeLiveActivityAction?.(id) ?? Promise.resolve(null);
}

export function pendingNativeLiveActivityActionId(): Promise<string | null> {
  return nativeLayout?.pendingLiveActivityActionId?.() ?? Promise.resolve(null);
}

export function subscribeNativeLiveActivityActions(listener: (event: { id: string }) => void): () => void {
  if (!nativeLayout?.pendingLiveActivityActionId || !nativeLayout.addListener) return () => {};
  const sub = nativeLayout.addListener("onLiveActivityAction", listener);
  return () => sub.remove();
}

const DEFAULT_WATCH_STATUS: NativeWatchStatus = {
  supported: false,
  paired: false,
  installed: false,
  reachable: false,
};

const SIM_WATCH_BRIDGE_URL =
  typeof __DEV__ !== "undefined" &&
  __DEV__ &&
  typeof (globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node === "undefined"
    ? "http://127.0.0.1:7879"
    : "";

export async function getNativeWatchStatus(): Promise<NativeWatchStatus> {
  if (nativeLayout?.getWatchStatus) {
    return nativeLayout.getWatchStatus();
  }
  if (SIM_WATCH_BRIDGE_URL) {
    try {
      const res = await fetch(`${SIM_WATCH_BRIDGE_URL}/status`);
      if (res.ok) return (await res.json()) as NativeWatchStatus;
    } catch {
      // Ignore when simulator bridge is not running
    }
  }
  return DEFAULT_WATCH_STATUS;
}

async function pushWatchSnapshot(bounded: WatchSnapshot): Promise<boolean> {
  const nativeOk = await (nativeLayout?.syncWatchSnapshot?.(bounded) ?? Promise.resolve(false));
  if (SIM_WATCH_BRIDGE_URL) {
    try {
      await fetch(`${SIM_WATCH_BRIDGE_URL}/snapshot`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(bounded),
      });
      return true;
    } catch {
      // Ignore when simulator bridge is not running
    }
  }
  return nativeOk;
}

// One transfer in flight; snapshots arriving meanwhile replace each other, since only the
// newest is worth sending. Every caller learns how the send that covered it went.
let watchNext: { snapshot: WatchSnapshot; waiters: ((ok: boolean) => void)[] } | null = null;
let watchDraining = false;

async function drainWatchSnapshots(): Promise<void> {
  watchDraining = true;
  try {
    while (watchNext) {
      const job = watchNext;
      watchNext = null;
      let ok = false;
      try {
        ok = await pushWatchSnapshot(job.snapshot);
      } catch {
        ok = false;
      }
      for (const resolve of job.waiters) resolve(ok);
    }
  } finally {
    watchDraining = false;
  }
}

export function syncNativeWatchSnapshot(snapshot: WatchSnapshot): Promise<boolean> {
  const bounded = watchSnapshotContent(snapshot);
  return new Promise((resolve) => {
    if (watchNext) {
      watchNext.snapshot = bounded;
      watchNext.waiters.push(resolve);
    } else {
      watchNext = { snapshot: bounded, waiters: [resolve] };
    }
    if (!watchDraining) void drainWatchSnapshots();
  });
}

export async function pendingNativeWatchCommandId(): Promise<string | null> {
  const nativeId = await (nativeLayout?.pendingWatchCommandId?.() ?? Promise.resolve(null));
  if (nativeId) return nativeId;
  if (SIM_WATCH_BRIDGE_URL) {
    try {
      const res = await fetch(`${SIM_WATCH_BRIDGE_URL}/commands/pending`);
      if (res.ok) {
        const data = (await res.json()) as { id?: string | null };
        return data.id ?? null;
      }
    } catch {
      // Ignore
    }
  }
  return null;
}

/** A command that arrived but isn't valid; its message is the reply the watch shows. */
export class WatchCommandRejected extends Error {}

/** Null when the command is gone or expired (the native queue has replied); throws WatchCommandRejected when invalid. */
export async function consumeNativeWatchCommand(id: string): Promise<WatchCommand | null> {
  let raw = await (nativeLayout?.consumeWatchCommand?.(id) ?? Promise.resolve(null));
  if (!raw && SIM_WATCH_BRIDGE_URL) {
    try {
      const res = await fetch(`${SIM_WATCH_BRIDGE_URL}/commands/consume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });
      if (res.ok) {
        const data = (await res.json()) as { command?: unknown };
        raw = data.command ?? null;
      }
    } catch {
      // Ignore
    }
  }
  if (!raw) return null;
  const parsed = watchCommandSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new WatchCommandRejected(
    parsed.error.issues.some((issue) => issue.code === "too_big")
      ? moduleText({ zh: "内容过长，请缩短后重试", en: "Too long. Shorten it and retry", ja: "長すぎます。短くして再試行してください" })
      : moduleText({ zh: "手表指令无法识别，请更新 iPhone 和手表上的 LinkShell", en: "Unknown Watch command. Update LinkShell on your iPhone and Watch", ja: "Watch のコマンドを認識できません。iPhone と Watch の LinkShell を更新してください" }),
  );
}

export async function completeNativeWatchCommand(id: string, ok: boolean, message?: string): Promise<void> {
  await (nativeLayout?.completeWatchCommand?.(id, ok, message) ?? Promise.resolve());
  if (SIM_WATCH_BRIDGE_URL) {
    try {
      await fetch(`${SIM_WATCH_BRIDGE_URL}/commands/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, ok, message }),
      });
    } catch {
      // Ignore
    }
  }
}

export function subscribeNativeWatchCommands(listener: (event: { id: string }) => void): () => void {
  const cleanups: (() => void)[] = [];
  if (nativeLayout?.pendingWatchCommandId && nativeLayout.addListener) {
    try {
      const sub = nativeLayout.addListener("onWatchCommand", listener);
      cleanups.push(() => sub.remove());
    } catch {
      // Ignore
    }
  }
  if (SIM_WATCH_BRIDGE_URL) {
    const timer = setInterval(async () => {
      const id = await pendingNativeWatchCommandId();
      if (id) listener({ id });
    }, 800);
    cleanups.push(() => clearInterval(timer));
  }
  return () => {
    for (const fn of cleanups) fn();
  };
}

export function subscribeNativeWatchStatus(listener: (status: NativeWatchStatus) => void): () => void {
  if (!nativeLayout?.getWatchStatus || !nativeLayout.addListener) return () => {};
  try {
    const sub = nativeLayout.addListener("onWatchStatus", listener);
    return () => sub.remove();
  } catch {
    return () => {};
  }
}

function adaptAndroidWindowMetrics(
  windowMetrics: LayoutMetrics,
  bounds: { x: number; y: number; width: number; height: number } | null,
  revision: string,
): LayoutMetrics {
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
    return { ...windowMetrics, revision };
  }
  const winW = windowMetrics.width > 0 ? windowMetrics.width : bounds.width;
  const winH = windowMetrics.height > 0 ? windowMetrics.height : bounds.height;
  const { x, y, width, height } = bounds;
  const insets = {
    top: Math.max(0, windowMetrics.insets.top - Math.max(0, y)),
    left: Math.max(0, windowMetrics.insets.left - Math.max(0, x)),
    right: Math.max(0, windowMetrics.insets.right - Math.max(0, winW - (x + width))),
    bottom: Math.max(0, windowMetrics.insets.bottom - Math.max(0, winH - (y + height))),
  };
  const divisions: DivisionRegion[] = [];
  for (const region of windowMetrics.divisions ?? []) {
    const left = Math.max(0, region.x - x);
    const top = Math.max(0, region.y - y);
    const right = Math.min(width, region.x + region.width - x);
    const bottom = Math.min(height, region.y + region.height - y);
    if (right > left || bottom > top) {
      divisions.push({
        x: left,
        y: top,
        width: Math.max(0, right - left),
        height: Math.max(0, bottom - top),
        active: region.active,
      });
    }
  }
  return {
    revision,
    width,
    height,
    insets,
    divisions,
    occlusions: windowMetrics.occlusions ?? [],
  };
}

function AndroidLayoutProbe({ onMetrics, revision }: { onMetrics: (metrics: LayoutMetrics) => void; revision: string }) {
  const viewRef = useRef<View>(null);
  const onMetricsRef = useRef(onMetrics);
  onMetricsRef.current = onMetrics;
  const revisionRef = useRef(revision);
  revisionRef.current = revision;
  const lastWindowMetricsRef = useRef<LayoutMetrics | null>(null);
  const lastLayoutRef = useRef<{ x: number; y: number; width: number; height: number } | null>(null);

  const emitAdapted = (windowMetrics: LayoutMetrics | null) => {
    if (!windowMetrics) return;
    lastWindowMetricsRef.current = windowMetrics;
    const node = viewRef.current;
    if (node && typeof node.measureInWindow === "function") {
      node.measureInWindow((wx, wy, width, height) => {
        if (width > 0 && height > 0) {
          lastLayoutRef.current = { x: wx, y: wy, width, height };
        }
        onMetricsRef.current(adaptAndroidWindowMetrics(windowMetrics, lastLayoutRef.current, revisionRef.current));
      });
      return;
    }
    onMetricsRef.current(adaptAndroidWindowMetrics(windowMetrics, lastLayoutRef.current, revisionRef.current));
  };

  useEffect(() => {
    if (!nativeLayout?.addListener) return;
    let disposed = false;
    let sub: { remove: () => void } | undefined;
    try {
      sub = nativeLayout.addListener("onAndroidLayoutMetrics", (metrics: LayoutMetrics) => {
        if (!disposed) emitAdapted(metrics);
      });
    } catch {
      // Older Android binary without WindowInfoTracker events.
    }
    void nativeLayout.requestAndroidLayoutMetrics?.()
      .then((metrics) => {
        if (!disposed && metrics) emitAdapted(metrics);
      })
      .catch(() => {});
    return () => {
      disposed = true;
      sub?.remove();
    };
  }, []);

  useEffect(() => {
    if (lastWindowMetricsRef.current) {
      emitAdapted(lastWindowMetricsRef.current);
    } else {
      void nativeLayout?.requestAndroidLayoutMetrics?.()
        .then((metrics) => {
          if (metrics) emitAdapted(metrics);
        })
        .catch(() => {});
    }
  }, [revision]);

  const handleLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (width <= 0 || height <= 0) return;
    lastLayoutRef.current = {
      x: lastLayoutRef.current?.x ?? 0,
      y: lastLayoutRef.current?.y ?? 0,
      width,
      height,
    };
    if (lastWindowMetricsRef.current) {
      emitAdapted(lastWindowMetricsRef.current);
    }
  };

  return (
    <View
      ref={viewRef}
      collapsable={false}
      pointerEvents="none"
      style={{ position: "absolute", inset: 0 }}
      onLayout={handleLayout}
    />
  );
}

export function LayoutProbe({ onMetrics, revision = "" }: { onMetrics: (metrics: LayoutMetrics) => void; revision?: string }) {
  if (NativeProbe) {
    return (
      <NativeProbe
        revision={revision}
        pointerEvents="none"
        style={{ position: "absolute", inset: 0 }}
        onMetrics={(event) => onMetrics(event.nativeEvent)}
      />
    );
  }
  if (Platform.OS === "android" && nativeLayout) {
    return <AndroidLayoutProbe onMetrics={onMetrics} revision={revision} />;
  }
  return null;
}

let composerPasteSubscriberCount = 0;

/**
 * Enables native image (and iOS URL-only) paste directly inside focused text inputs while
 * a composer accepting image attachments is active, delivering pasted image files here.
 */
export function subscribeComposerImagePaste(listener: (image: ComposerPastedImage) => void): () => void {
  if (!nativeLayout?.addListener) return () => {};
  composerPasteSubscriberCount += 1;
  if (composerPasteSubscriberCount === 1) {
    void nativeLayout.setComposerImagePasteEnabled?.(true).catch(() => {});
  }
  let sub: { remove: () => void } | undefined;
  try {
    sub = nativeLayout.addListener("onComposerImagePaste", (payload: ComposerPastedImage) => {
      if (payload?.uri) listener(payload);
    });
  } catch {
    // Older native binary without image paste support.
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    sub?.remove();
    composerPasteSubscriberCount = Math.max(0, composerPasteSubscriberCount - 1);
    if (composerPasteSubscriberCount === 0) {
      void nativeLayout.setComposerImagePasteEnabled?.(false).catch(() => {});
    }
  };
}
