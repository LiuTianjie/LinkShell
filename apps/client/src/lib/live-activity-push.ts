import { HostLink, TunnelSocket } from "@linkshell/client-core";
import type { MethodParams } from "@linkshell/wire";
import { getRandomBytes } from "expo-crypto";
import { useEffect } from "react";
import { AppState, Platform } from "react-native";
import { create } from "zustand";
import * as linkLayout from "../../modules/link-layout";
import type { NativeLiveActivityInfo } from "../../modules/link-layout";
import { useAccount } from "./account";
import * as clientModule from "./client";
import * as computersModule from "./computers";
import type { Computer } from "./computers";
import { mobileChannelCodec } from "@/lib/channel-codec";
import { deviceIdentity } from "./identity";
import { currentLocale, localText, type Locale } from "./locale-text";
import { readSecret, writeSecret } from "./secure";
import { createSocket } from "./socket";

const KEY = "linkshell.live-activity.push.v1";
const MAX_SAVED_RECORDS = 16;
const MAX_PUSH_TO_START_HOSTS = 32;
const MAX_ENDED_CACHE = 64;
const ENDED_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const PUSH_TO_START_RESYNC_MS = 5 * 60_000;
export const TRANSIENT_TUNNEL_TIMEOUT_MS = 12_000;
export const ACTIVITY_ROTATE_AGE_MS = 7 * 60 * 60 * 1000;
const ACTIVITY_EXPIRING_SOON_AGE_MS = 6.5 * 60 * 60 * 1000;
const ACTIVITY_TTL_MS = 8 * 60 * 60 * 1000;

interface SavedRegistration {
  activityId: string;
  computerKey: string;
  token: string;
  grant: string;
  owner: string;
  serviceUrl: string;
  expiresAt?: number;
  registeredAt?: number;
  createdAt?: number;
  pendingHostSubscribe?: boolean;
  ended?: boolean;
}

interface SavedPushToStartAuth {
  deviceId: string;
  token: string;
  grant: string;
  owner: string;
  serviceUrl: string;
  expiresAt?: number;
  registeredAt?: number;
}

interface SavedPushToStartHostLedger {
  token: string;
  grantHash: string;
  expiresAt: number;
  syncedAt: number;
  /** The app language the computer was last told; absent on ledgers written before it was sent (Chinese). */
  locale?: Locale;
}

/** Legacy schema v1 push-to-start entry (keyed to a single computerKey). */
interface LegacySavedPushToStart {
  deviceId: string;
  token: string;
  grant: string;
  owner: string;
  serviceUrl: string;
  computerKey: string;
  expiresAt?: number;
  registeredAt?: number;
}

interface LegacySavedRegistrationsV1 {
  records: SavedRegistration[];
  deviceId?: string;
  pushToStart?: LegacySavedPushToStart;
}

interface SavedRegistrationsV2 {
  schema: 2;
  records: SavedRegistration[];
  deviceId?: string;
  pushToStartAuth?: SavedPushToStartAuth;
  pushToStartHosts: Record<string, SavedPushToStartHostLedger>;
}

type LiveActivityStatusKind =
  | "unsupported"
  | "disabled_in_settings"
  | "local_only_no_account"
  | "connecting_remote"
  | "remote_active"
  | "remote_expiring_soon"
  | "push_to_start_ready"
  | "error";

interface LiveActivityStatusSnapshot {
  status: LiveActivityStatusKind;
  label: string;
  detail: string;
  reason?: string;
  pushToStartComputers: number;
  activeActivityExpiresAt?: number;
  canOpenSystemSettings: boolean;
}

function buildLiveActivityStatusSnapshot(input: {
  status: LiveActivityStatusKind;
  reason?: string;
  pushToStartComputers?: number;
  activeActivityExpiresAt?: number;
}): LiveActivityStatusSnapshot {
  const pushToStartComputers = Math.max(0, input.pushToStartComputers ?? 0);
  switch (input.status) {
    case "unsupported":
      return {
        status: "unsupported",
        label: localText({ zh: "当前设备不支持实时活动", en: "This device doesn't support Live Activities", ja: "このデバイスはライブアクティビティに非対応です" }),
        detail: localText({ zh: "需要支持 ActivityKit 的 iOS 设备以使用锁屏和灵动岛实时活动", en: "Lock Screen and Dynamic Island Live Activities need an iOS device with ActivityKit", ja: "ロック画面と Dynamic Island のライブアクティビティには ActivityKit 対応の iOS デバイスが必要です" }),
        pushToStartComputers: 0,
        canOpenSystemSettings: false,
      };
    case "disabled_in_settings":
      return {
        status: "disabled_in_settings",
        label: localText({ zh: "已在系统设置中关闭实时活动", en: "Live Activities are off in Settings", ja: "設定でライブアクティビティがオフです" }),
        detail: localText({ zh: "请在系统设置中为 LinkShell 开启「实时活动」，以显示锁屏和灵动岛进展", en: "Turn on Live Activities for LinkShell in Settings to show progress on the Lock Screen and Dynamic Island", ja: "設定で LinkShell の「ライブアクティビティ」をオンにすると、ロック画面と Dynamic Island に進捗が表示されます" }),
        pushToStartComputers: 0,
        canOpenSystemSettings: true,
      };
    case "local_only_no_account":
      return {
        status: "local_only_no_account",
        label: localText({ zh: "仅前台本地实时活动", en: "Local Live Activity only", ja: "ローカルのライブアクティビティのみ" }),
        detail: localText({ zh: "仅前台本地实时活动（登录账号后可开启锁屏后台远程更新与自动拉起）", en: "Live Activity updates only while the app is open (sign in to get Lock Screen updates in the background and automatic start)", ja: "アプリ表示中のみ更新されます（ログインするとロック画面のバックグラウンド更新と自動起動を利用できます）" }),
        pushToStartComputers: 0,
        canOpenSystemSettings: false,
      };
    case "connecting_remote":
      return {
        status: "connecting_remote",
        label: localText({ zh: "正在连接远程实时活动", en: "Connecting remote Live Activity", ja: "リモートのライブアクティビティに接続中" }),
        detail: localText({ zh: "正在向推送服务与电脑同步锁屏后台更新通道…", en: "Setting up background Lock Screen updates with the push service and your computer…", ja: "プッシュサービスとコンピュータにロック画面の更新チャネルを同期中…" }),
        pushToStartComputers,
        ...(input.activeActivityExpiresAt ? { activeActivityExpiresAt: input.activeActivityExpiresAt } : {}),
        canOpenSystemSettings: false,
      };
    case "remote_active":
      return {
        status: "remote_active",
        label: localText({ zh: "锁屏远程更新已就绪", en: "Lock Screen updates ready", ja: "ロック画面の更新を利用できます" }),
        detail:
          pushToStartComputers > 0
            ? localText({
                zh: `锁屏后台实时同步中 · 已为 ${pushToStartComputers} 台电脑开启自动拉起`,
                en: `Syncing to the Lock Screen in the background · Auto start on for ${pushToStartComputers} computer${pushToStartComputers === 1 ? "" : "s"}`,
                ja: `ロック画面にバックグラウンド同期中 · ${pushToStartComputers} 台のコンピュータで自動起動オン`,
              })
            : localText({ zh: "锁屏与灵动岛后台实时同步中", en: "Syncing to the Lock Screen and Dynamic Island in the background", ja: "ロック画面と Dynamic Island にバックグラウンド同期中" }),
        pushToStartComputers,
        ...(input.activeActivityExpiresAt ? { activeActivityExpiresAt: input.activeActivityExpiresAt } : {}),
        canOpenSystemSettings: false,
      };
    case "remote_expiring_soon":
      return {
        status: "remote_expiring_soon",
        label: localText({ zh: "实时活动即将到期", en: "Live Activity expiring soon", ja: "ライブアクティビティがまもなく終了" }),
        detail: localText({ zh: "当前实时活动接近系统 8 小时推送上限，回到前台将自动无感续期", en: "This Live Activity is near the system's 8 hour push limit. It renews automatically when you open the app", ja: "このライブアクティビティはシステムの 8 時間のプッシュ上限に近づいています。アプリを開くと自動で更新されます" }),
        pushToStartComputers,
        ...(input.activeActivityExpiresAt ? { activeActivityExpiresAt: input.activeActivityExpiresAt } : {}),
        canOpenSystemSettings: false,
      };
    case "push_to_start_ready":
      return {
        status: "push_to_start_ready",
        label: localText({ zh: "后台自动拉起已就绪", en: "Background auto start ready", ja: "バックグラウンド自動起動を利用できます" }),
        detail:
          pushToStartComputers > 0
            ? localText({
                zh: `已为 ${pushToStartComputers} 台电脑开启锁屏自动拉起，等待确认或出错时自动显示`,
                en: `Auto start on for ${pushToStartComputers} computer${pushToStartComputers === 1 ? "" : "s"}. Shows on the Lock Screen when something needs approval or fails`,
                ja: `${pushToStartComputers} 台のコンピュータでロック画面の自動起動がオンです。承認待ちやエラー時に自動表示されます`,
              })
            : localText({ zh: "锁屏自动拉起通道已就绪", en: "Lock Screen auto start ready", ja: "ロック画面の自動起動を利用できます" }),
        pushToStartComputers,
        canOpenSystemSettings: false,
      };
    case "error":
      return {
        status: "error",
        label: localText({ zh: "远程实时活动暂不可用", en: "Remote Live Activity unavailable", ja: "リモートのライブアクティビティは利用できません" }),
        detail: input.reason?.trim() || localText({ zh: "暂时无法连接实时活动推送服务，稍后将自动重试", en: "Can't reach the Live Activity push service. Retrying automatically", ja: "ライブアクティビティのプッシュサービスに接続できません。自動で再試行します" }),
        ...(input.reason ? { reason: input.reason } : {}),
        pushToStartComputers,
        ...(input.activeActivityExpiresAt ? { activeActivityExpiresAt: input.activeActivityExpiresAt } : {}),
        canOpenSystemSettings: false,
      };
  }
}

export const useLiveActivityStatus = create<LiveActivityStatusSnapshot>(() =>
  buildLiveActivityStatusSnapshot({ status: "connecting_remote" }),
);

function setLiveActivityStatus(next: LiveActivityStatusSnapshot) {
  const prev = useLiveActivityStatus.getState();
  if (
    prev.status === next.status &&
    prev.label === next.label &&
    prev.detail === next.detail &&
    prev.reason === next.reason &&
    prev.pushToStartComputers === next.pushToStartComputers &&
    prev.activeActivityExpiresAt === next.activeActivityExpiresAt &&
    prev.canOpenSystemSettings === next.canOpenSystemSettings
  ) {
    return;
  }
  useLiveActivityStatus.setState(next);
}

/** Deterministic non-secret digest of a grant so per-computer ledgers never duplicate raw grants. */
export function hashGrant(grant: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < grant.length; i += 1) {
    const ch = grant.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + i), 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function pruneRecords(items: SavedRegistration[], now = Date.now()): SavedRegistration[] {
  const active = items.filter((item) => !item.ended && (item.expiresAt === undefined || item.expiresAt > now));
  if (active.length <= MAX_SAVED_RECORDS) return active;
  return active
    .slice()
    .sort((a, b) => (b.registeredAt ?? 0) - (a.registeredAt ?? 0))
    .slice(0, MAX_SAVED_RECORDS);
}

function prunePushToStartHosts(
  hosts: Record<string, SavedPushToStartHostLedger> | undefined,
): Record<string, SavedPushToStartHostLedger> {
  if (!hosts || typeof hosts !== "object") return {};
  const entries = Object.entries(hosts).filter(
    ([key, value]) =>
      Boolean(key) &&
      value &&
      typeof value.token === "string" &&
      typeof value.grantHash === "string" &&
      Number.isFinite(value.expiresAt) &&
      Number.isFinite(value.syncedAt),
  );
  if (entries.length <= MAX_PUSH_TO_START_HOSTS) return Object.fromEntries(entries);
  return Object.fromEntries(
    entries
      .sort((a, b) => b[1].syncedAt - a[1].syncedAt)
      .slice(0, MAX_PUSH_TO_START_HOSTS),
  );
}

/** Reads Keychain storage and seamlessly migrates schema v1 bundles to schema v2. */
export function migrateSavedRegistrations(
  saved: SavedRegistrationsV2 | LegacySavedRegistrationsV1 | SavedRegistration | null | undefined,
): SavedRegistrationsV2 {
  if (!saved) return { schema: 2, records: [], pushToStartHosts: {} };
  if (!("records" in saved)) {
    return { schema: 2, records: [saved], pushToStartHosts: {} };
  }
  if ("schema" in saved && saved.schema === 2) {
    return {
      schema: 2,
      records: Array.isArray(saved.records) ? saved.records : [],
      ...(saved.deviceId ? { deviceId: saved.deviceId } : {}),
      ...(saved.pushToStartAuth ? { pushToStartAuth: saved.pushToStartAuth } : {}),
      pushToStartHosts: prunePushToStartHosts(saved.pushToStartHosts),
    };
  }
  const legacy = saved as LegacySavedRegistrationsV1;
  const legacyPts = legacy.pushToStart;
  const pushToStartAuth: SavedPushToStartAuth | undefined = legacyPts
    ? {
        deviceId: legacyPts.deviceId,
        token: legacyPts.token,
        grant: legacyPts.grant,
        owner: legacyPts.owner,
        serviceUrl: legacyPts.serviceUrl,
        ...(legacyPts.expiresAt !== undefined ? { expiresAt: legacyPts.expiresAt } : {}),
        ...(legacyPts.registeredAt !== undefined ? { registeredAt: legacyPts.registeredAt } : {}),
      }
    : undefined;
  const pushToStartHosts: Record<string, SavedPushToStartHostLedger> = {};
  if (legacyPts?.computerKey && legacyPts.expiresAt && legacyPts.registeredAt) {
    pushToStartHosts[legacyPts.computerKey] = {
      token: legacyPts.token,
      grantHash: hashGrant(legacyPts.grant),
      expiresAt: legacyPts.expiresAt,
      syncedAt: legacyPts.registeredAt,
    };
  }
  const deviceId = legacy.deviceId || legacyPts?.deviceId;
  return {
    schema: 2,
    records: Array.isArray(legacy.records) ? legacy.records : [],
    ...(deviceId ? { deviceId } : {}),
    ...(pushToStartAuth ? { pushToStartAuth } : {}),
    pushToStartHosts,
  };
}

function readBundle(): SavedRegistrationsV2 {
  const saved = readSecret<SavedRegistrationsV2 | LegacySavedRegistrationsV1 | SavedRegistration>(KEY);
  return migrateSavedRegistrations(saved);
}

function records(): SavedRegistration[] {
  return pruneRecords(readBundle().records);
}

function writeBundle(bundle: SavedRegistrationsV2) {
  writeSecret(KEY, {
    schema: 2,
    records: pruneRecords(bundle.records),
    ...(bundle.deviceId ? { deviceId: bundle.deviceId } : {}),
    ...(bundle.pushToStartAuth ? { pushToStartAuth: bundle.pushToStartAuth } : {}),
    pushToStartHosts: prunePushToStartHosts(bundle.pushToStartHosts),
  });
}

function save(record: SavedRegistration) {
  // Merge against the latest Keychain value: an old connection can finish a
  // registration while the newly selected computer is registering its own.
  const current = readBundle();
  writeBundle({
    ...current,
    records: [...current.records.filter((item) => item.activityId !== record.activityId), record],
  });
}

function removeRecords(predicate: (record: SavedRegistration) => boolean): SavedRegistration[] {
  const current = readBundle();
  const removed: SavedRegistration[] = [];
  const kept: SavedRegistration[] = [];
  for (const item of current.records) {
    if (predicate(item)) removed.push(item);
    else kept.push(item);
  }
  if (removed.length || kept.length !== pruneRecords(kept).length) {
    writeBundle({ ...current, records: kept });
  }
  return removed;
}

function savePushToStartAuth(
  pushToStartAuth: SavedPushToStartAuth | undefined,
  pushToStartHosts?: Record<string, SavedPushToStartHostLedger>,
) {
  const current = readBundle();
  writeBundle({
    ...current,
    ...(pushToStartAuth ? { deviceId: pushToStartAuth.deviceId, pushToStartAuth } : { pushToStartAuth: undefined }),
    pushToStartHosts: pushToStartHosts ?? current.pushToStartHosts,
  });
}

function savePushToStartHost(computerKey: string, ledger: SavedPushToStartHostLedger) {
  const current = readBundle();
  writeBundle({
    ...current,
    pushToStartHosts: {
      ...current.pushToStartHosts,
      [computerKey]: ledger,
    },
  });
}

function ensureDeviceId(): string {
  const current = readBundle();
  const existing = current.deviceId || current.pushToStartAuth?.deviceId;
  if (existing) return existing;
  const generated = `ios-${randomHex(12)}`;
  writeBundle({ ...current, deviceId: generated });
  return generated;
}

function randomHex(bytes: number): string {
  return Array.from(getRandomBytes(bytes), (value) => value.toString(16).padStart(2, "0")).join("");
}

function optionalLinkLayoutFn<K extends keyof typeof linkLayout>(key: K): (typeof linkLayout)[K] | undefined {
  try {
    if (!Object.prototype.hasOwnProperty.call(linkLayout, key)) return undefined;
    const value = linkLayout[key];
    return typeof value === "function" ? value : undefined;
  } catch {
    return undefined;
  }
}

function getKnownComputersState(): {
  computers: Computer[];
  relayStatus: Record<string, string>;
} {
  try {
    const useComputers = "useComputers" in computersModule ? computersModule.useComputers : undefined;
    const listComputers = "listComputers" in computersModule ? computersModule.listComputers : undefined;
    if (!useComputers?.getState || !listComputers) return { computers: [], relayStatus: {} };
    const state = useComputers.getState();
    return {
      computers: listComputers(state),
      relayStatus: state.relayStatus ?? {},
    };
  } catch {
    return { computers: [], relayStatus: {} };
  }
}

function findKnownComputer(computerKey: string): Computer | undefined {
  if (!computerKey) return undefined;
  return getKnownComputersState().computers.find((item) => item.key === computerKey);
}

async function callTransientComputer<
  M extends "liveActivities.subscribe" | "liveActivities.unsubscribe" | "liveActivities.registerPushToStart",
>(
  target: Computer,
  method: M,
  params: MethodParams<M>,
  timeoutMs = TRANSIENT_TUNNEL_TIMEOUT_MS,
): Promise<void> {
  const relayFor = "relayFor" in computersModule ? computersModule.relayFor : undefined;
  const accessToken = "accessToken" in clientModule ? clientModule.accessToken : undefined;
  if (target.kind === "relay" && !relayFor) {
    throw new Error("relay_unavailable");
  }
  if (target.kind === "relay" && relayFor) {
    try {
      const relay = relayFor(target.gateway);
      if (relay.status !== "online") relay.reconnectNow?.();
    } catch {
      /* Proceed to open tunnel and let timeout govern failure. */
    }
  }
  const transientLink =
    target.kind === "direct"
      ? new HostLink({
          url: target.url,
          createSocket: (url) =>
            target.machine && relayFor
              ? new TunnelSocket(relayFor(url), deviceIdentity(), target.machine, { codec: mobileChannelCodec() })
              : createSocket(url),
          lazyImages: true,
          heartbeatMs: 0,
          requestTimeoutMs: timeoutMs,
          ...(accessToken ? { accessToken: accessToken(target) } : {}),
        })
      : new HostLink({
          url: target.key,
          createSocket: () => new TunnelSocket(relayFor!(target.gateway), deviceIdentity(), target.machine, { codec: mobileChannelCodec() }),
          lazyImages: true,
          heartbeatMs: 0,
          requestTimeoutMs: timeoutMs,
          ...(accessToken ? { accessToken: accessToken(target) } : {}),
        });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    transientLink.start();
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("transient_tunnel_timeout")), timeoutMs);
    });
    await Promise.race([transientLink.call(method, params, timeoutMs), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    transientLink.stop();
  }
}

async function revoke(record: SavedRegistration) {
  try {
    await fetch(`${record.serviceUrl}/v1/activities/${record.activityId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${record.grant}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    /* Every server grant also expires; logging out never waits for a push service. */
  }
}

async function revokePushToStart(record: SavedPushToStartAuth) {
  try {
    await fetch(`${record.serviceUrl}/v1/push-to-start/${encodeURIComponent(record.deviceId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${record.grant}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    /* Best-effort revocation on logout or service switch. */
  }
}

function countSyncedPushToStartComputers(bundle: SavedRegistrationsV2, now = Date.now()): number {
  const auth = bundle.pushToStartAuth;
  if (!auth || !auth.expiresAt || auth.expiresAt <= now) return 0;
  const gHash = hashGrant(auth.grant);
  return Object.values(bundle.pushToStartHosts).filter(
    (entry) => entry.token === auth.token && entry.grantHash === gHash && entry.expiresAt > now,
  ).length;
}

/**
 * Registers both per-activity ActivityKit tokens and iOS 17.2+ `pushToStartToken`
 * across all known computers so a task started from any Mac can wake Dynamic Island
 * even when another Mac is selected or the app was suspended.
 */
/**
 * `locale` is the app's language: the host writes the Lock Screen text it pushes while the app is
 * not running in it. A change re-registers with every computer.
 */
export function useLiveActivityPush(locale: Locale = currentLocale()) {
  const { computer, link } = clientModule.useConnection();
  const computerKey = computer.key;
  const owner = useAccount((state) => state.session?.userId);
  useEffect(() => {
    const pushURL = linkLayout.liveActivityPushURL;
    const checkAvailable = optionalLinkLayoutFn("isNativeLiveActivityAvailable");
    const releaseBgTask = optionalLinkLayoutFn("releaseNativeLiveActivityRegistrationTask");
    const setNativePtsAuth = optionalLinkLayoutFn("setNativeLiveActivityPushToStartAuth");
    const mirrorPushToStartAuth = (auth: SavedPushToStartAuth | undefined) => {
      if (!setNativePtsAuth) return;
      void setNativePtsAuth(
        auth ? { deviceId: auth.deviceId, grant: auth.grant, serviceUrl: auth.serviceUrl } : null,
      ).catch(() => {});
    };
    const platformOS = Platform?.OS;
    if (platformOS && platformOS !== "ios") {
      setLiveActivityStatus(buildLiveActivityStatusSnapshot({ status: "unsupported" }));
      return;
    }
    if (!pushURL) {
      if (checkAvailable) {
        void checkAvailable()
          .then((available) => {
            setLiveActivityStatus(
              buildLiveActivityStatusSnapshot({
                status: available ? "local_only_no_account" : "disabled_in_settings",
              }),
            );
          })
          .catch(() => {
            setLiveActivityStatus(buildLiveActivityStatusSnapshot({ status: "unsupported" }));
          });
      } else {
        setLiveActivityStatus(buildLiveActivityStatusSnapshot({ status: "unsupported" }));
      }
      return;
    }
    const bundle = readBundle();
    const previous = bundle.records;
    const previousPushToStart = bundle.pushToStartAuth;
    if (!owner) {
      mirrorPushToStartAuth(undefined);
      if (previous.length || previousPushToStart || Object.keys(bundle.pushToStartHosts).length) {
        // A late async Keychain deletion could erase a new login's registration.
        writeSecret(KEY, null);
        for (const record of previous) void revoke(record);
        if (previousPushToStart) void revokePushToStart(previousPushToStart);
        // Only reset activities delegated to a signed-out account's remote push grant;
        // non-account / QR-paired users simply skip APNs registration and keep local Live Activities.
        if (previous.length) void linkLayout.endNativeLiveActivity();
      }
      if (checkAvailable) {
        void checkAvailable()
          .then((available) => {
            setLiveActivityStatus(
              buildLiveActivityStatusSnapshot({
                status: available ? "local_only_no_account" : "disabled_in_settings",
              }),
            );
          })
          .catch(() => {
            setLiveActivityStatus(buildLiveActivityStatusSnapshot({ status: "local_only_no_account" }));
          });
      } else {
        setLiveActivityStatus(buildLiveActivityStatusSnapshot({ status: "local_only_no_account" }));
      }
      return;
    }
    let disposed = false;
    let busy = false;
    let pending = false;
    let globalGeneration = 0;
    const activityGenerations = new Map<string, number>();
    const endedIds = new Map<string, number>();
    const handedOff = new Map<string, number>();
    const fanoutAttemptedAt = new Map<string, number>();
    const expired410Ids = new Set<string>();
    const rotatingIds = new Set<string>();
    let revalidate = false;
    let lastError: string | undefined;

    const markEnded = (activityId: string) => {
      const now = Date.now();
      for (const [id, at] of endedIds) {
        if (now - at > ENDED_CACHE_TTL_MS) endedIds.delete(id);
      }
      endedIds.delete(activityId);
      endedIds.set(activityId, now);
      while (endedIds.size > MAX_ENDED_CACHE) {
        const oldest = endedIds.keys().next().value;
        if (oldest === undefined) break;
        endedIds.delete(oldest);
      }
    };
    const isEnded = (activityId: string) => {
      const at = endedIds.get(activityId);
      if (at === undefined) return false;
      if (Date.now() - at > ENDED_CACHE_TTL_MS) {
        endedIds.delete(activityId);
        return false;
      }
      return true;
    };

    const prunedPrevious = pruneRecords(previous);
    const obsolete = prunedPrevious.filter((record) => record.owner !== owner || record.serviceUrl !== pushURL);
    const obsoletePushToStart =
      previousPushToStart && (previousPushToStart.owner !== owner || previousPushToStart.serviceUrl !== pushURL)
        ? previousPushToStart
        : undefined;
    if (obsolete.length || obsoletePushToStart || prunedPrevious.length !== previous.length) {
      writeBundle({
        ...bundle,
        records: prunedPrevious.filter((record) => !obsolete.includes(record)),
        ...(previousPushToStart && !obsoletePushToStart ? { pushToStartAuth: previousPushToStart } : { pushToStartAuth: undefined }),
        pushToStartHosts: obsoletePushToStart ? {} : bundle.pushToStartHosts,
      });
      for (const record of obsolete) void revoke(record);
      if (obsoletePushToStart) {
        void revokePushToStart(obsoletePushToStart);
        mirrorPushToStartAuth(undefined);
      }
    }
    if (previousPushToStart && !obsoletePushToStart) {
      // Mirror existing push-to-start credentials into native Keychain on mount so upgrading
      // devices immediately enable pure-Swift background token binding.
      mirrorPushToStartAuth(previousPushToStart);
    }
    const reset = obsolete.length ? linkLayout.endNativeLiveActivity() : Promise.resolve();

    const updateObservableStatus = async (nativeList?: NativeLiveActivityInfo[]) => {
      if (disposed) return;
      if (checkAvailable) {
        const available = await checkAvailable().catch(() => true);
        if (disposed) return;
        if (!available) {
          setLiveActivityStatus(buildLiveActivityStatusSnapshot({ status: "disabled_in_settings" }));
          return;
        }
      }
      const now = Date.now();
      const latestBundle = readBundle();
      const pushToStartComputers = countSyncedPushToStartComputers(latestBundle, now);
      const listFn = optionalLinkLayoutFn("listNativeLiveActivities");
      const activeNative = (nativeList ?? (listFn ? await listFn().catch(() => []) : [])).filter(
        (item) => item.activityState === "active" || item.activityState === "stale",
      );
      if (disposed) return;

      const selectedNative = activeNative.find((item) => item.computerKey === computerKey) ?? activeNative[0];
      const savedActive = selectedNative
        ? latestBundle.records.find((item) => item.activityId === selectedNative.activityId)
        : latestBundle.records.find((item) => item.computerKey === computerKey && !item.ended && (item.expiresAt ?? 0) > now)
          ?? latestBundle.records.find((item) => !item.ended && (item.expiresAt ?? 0) > now);

      if (selectedNative || savedActive) {
        const createdAt = selectedNative?.createdAt || savedActive?.createdAt;
        const expiresAt = createdAt ? createdAt + ACTIVITY_TTL_MS : savedActive?.expiresAt;
        const remoteReady = Boolean(selectedNative?.remoteReady) || Boolean(savedActive && !savedActive.pendingHostSubscribe && savedActive.registeredAt);
        const expiringSoon = Boolean(
          selectedNative?.activityState === "stale" ||
            (createdAt && now - createdAt >= ACTIVITY_EXPIRING_SOON_AGE_MS) ||
            (!createdAt && savedActive?.expiresAt && savedActive.expiresAt - now <= 15 * 60_000),
        );
        if (remoteReady) {
          setLiveActivityStatus(
            buildLiveActivityStatusSnapshot({
              status: expiringSoon ? "remote_expiring_soon" : "remote_active",
              pushToStartComputers,
              activeActivityExpiresAt: expiresAt,
            }),
          );
          return;
        }
        if (lastError) {
          setLiveActivityStatus(
            buildLiveActivityStatusSnapshot({
              status: "error",
              reason: lastError,
              pushToStartComputers,
              activeActivityExpiresAt: expiresAt,
            }),
          );
          return;
        }
        setLiveActivityStatus(
          buildLiveActivityStatusSnapshot({
            status: "connecting_remote",
            pushToStartComputers,
            activeActivityExpiresAt: expiresAt,
          }),
        );
        return;
      }

      if (pushToStartComputers > 0) {
        setLiveActivityStatus(
          buildLiveActivityStatusSnapshot({
            status: "push_to_start_ready",
            pushToStartComputers,
          }),
        );
        return;
      }
      if (lastError) {
        setLiveActivityStatus(
          buildLiveActivityStatusSnapshot({
            status: "error",
            reason: lastError,
            pushToStartComputers: 0,
          }),
        );
        return;
      }
      setLiveActivityStatus(buildLiveActivityStatusSnapshot({ status: "connecting_remote", pushToStartComputers: 0 }));
    };

    const registerActivityWithServer = async (
      record: SavedRegistration,
      deviceId: string,
      startGlobal: number,
    ): Promise<boolean> => {
      const token = await useAccount.getState().token();
      if (!token || disposed || globalGeneration !== startGlobal || useAccount.getState().session?.userId !== owner) {
        return false;
      }
      let response = await fetch(`${pushURL}/v1/activities/${record.activityId}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          token: record.token,
          grant: record.grant,
          computerKey: record.computerKey,
          deviceId,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      // Older push services enforce a strict { token, grant } schema; fall back once on 400.
      if (response.status === 400) {
        response = await fetch(`${pushURL}/v1/activities/${record.activityId}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ token: record.token, grant: record.grant }),
          signal: AbortSignal.timeout(10_000),
        });
      }
      if (response.status === 410) {
        expired410Ids.add(record.activityId);
        lastError = localText({ zh: "实时活动通道已过期，正在续期", en: "Live Activity channel expired, renewing", ja: "ライブアクティビティのチャネルが期限切れです。更新中" });
        return false;
      }
      if (!response.ok) {
        lastError = localText({ zh: `推送服务暂不可用 (HTTP ${response.status})`, en: `Push service unavailable (HTTP ${response.status})`, ja: `プッシュサービスを利用できません (HTTP ${response.status})` });
        return false;
      }
      const result = (await response.json()) as { activityId?: string; expiresAt?: number };
      if (result.activityId !== record.activityId || !Number.isSafeInteger(result.expiresAt) || result.expiresAt! <= Date.now()) {
        return false;
      }
      record.expiresAt = result.expiresAt;
      record.registeredAt = Date.now();
      lastError = undefined;
      return true;
    };

    const rotateExpiringActivities = async (startGlobal: number): Promise<NativeLiveActivityInfo[] | undefined> => {
      const listFn = optionalLinkLayoutFn("listNativeLiveActivities");
      const replaceFn = optionalLinkLayoutFn("createReplacementNativeLiveActivity");
      const endByIdFn = optionalLinkLayoutFn("endNativeLiveActivityById");
      if (!listFn) return undefined;
      const listed = await listFn().catch(() => []);
      if (disposed || globalGeneration !== startGlobal) return listed;
      if (AppState.currentState !== "active" || !replaceFn) return listed;

      const now = Date.now();
      const deviceId = ensureDeviceId();
      let rotatedAny = false;
      for (const item of listed) {
        if (disposed || globalGeneration !== startGlobal) break;
        if (item.activityState !== "active" && item.activityState !== "stale") continue;
        if (!item.computerKey || rotatingIds.has(item.activityId) || isEnded(item.activityId)) continue;
        const needsRotation =
          item.activityState === "stale" ||
          (item.createdAt > 0 && now - item.createdAt >= ACTIVITY_ROTATE_AGE_MS) ||
          expired410Ids.has(item.activityId);
        if (!needsRotation) continue;

        const isSelected = item.computerKey === computerKey;
        const target = isSelected ? undefined : findKnownComputer(item.computerKey);
        if (isSelected && link.status !== "online") continue;
        if (!isSelected && !target) continue;

        rotatingIds.add(item.activityId);
        let replacementId: string | undefined;
        let replacementRecord: SavedRegistration | undefined;
        try {
          const replacement = await replaceFn(item.activityId);
          if (!replacement?.activityId || !replacement.token) {
            if (replacement?.activityId) await endByIdFn?.(replacement.activityId).catch(() => {});
            continue;
          }
          replacementId = replacement.activityId;
          replacementRecord = {
            activityId: replacement.activityId,
            computerKey: replacement.computerKey || item.computerKey,
            token: replacement.token,
            grant: randomHex(32),
            owner,
            serviceUrl: pushURL,
            createdAt: replacement.createdAt || Date.now(),
            pendingHostSubscribe: true,
          };
          save(replacementRecord);
          const ok = await registerActivityWithServer(replacementRecord, deviceId, startGlobal);
          if (!ok || disposed || globalGeneration !== startGlobal) {
            removeRecords((entry) => entry.activityId === replacementRecord!.activityId);
            void revoke(replacementRecord);
            await endByIdFn?.(replacement.activityId).catch(() => {});
            continue;
          }
          const subPayload = {
            activityId: replacementRecord.activityId,
            computerKey: replacementRecord.computerKey,
            serviceUrl: pushURL,
            grant: replacementRecord.grant,
            expiresAt: replacementRecord.expiresAt!,
            deviceId,
            locale,
          };
          if (isSelected && link.status === "online") {
            await link.call("liveActivities.subscribe", subPayload);
          } else if (target) {
            await callTransientComputer(target, "liveActivities.subscribe", subPayload, TRANSIENT_TUNNEL_TIMEOUT_MS);
          }
          if (disposed || globalGeneration !== startGlobal) {
            const failedId = replacementRecord.activityId;
            removeRecords((entry) => entry.activityId === failedId);
            void revoke(replacementRecord);
            await endByIdFn?.(replacement.activityId).catch(() => {});
            continue;
          }
          replacementRecord.pendingHostSubscribe = false;
          save(replacementRecord);
          await linkLayout.setNativeLiveActivityPushReady(replacementRecord.activityId);
          handedOff.set(`${replacementRecord.activityId}:${replacementRecord.token}`, Date.now());

          // Atomically retire the old activity ONLY after the replacement is active & subscribed.
          markEnded(item.activityId);
          expired410Ids.delete(item.activityId);
          const removedOld = removeRecords((entry) => entry.activityId === item.activityId);
          for (const old of removedOld) void revoke(old);
          await endByIdFn?.(item.activityId).catch(() => {});
          if (isSelected && link.status === "online") {
            void link.call("liveActivities.unsubscribe", { activityId: item.activityId }).catch(() => {});
          } else if (target) {
            void callTransientComputer(target, "liveActivities.unsubscribe", { activityId: item.activityId }, 10_000).catch(() => {});
          }
          rotatedAny = true;
        } catch {
          if (replacementRecord) {
            removeRecords((entry) => entry.activityId === replacementRecord!.activityId);
            void revoke(replacementRecord);
          }
          if (replacementId) {
            await endByIdFn?.(replacementId).catch(() => {});
          }
        } finally {
          rotatingIds.delete(item.activityId);
        }
      }
      return rotatedAny ? await listFn().catch(() => listed) : listed;
    };

    const syncPushToStart = async (startGlobal: number) => {
      const getPushToStart = optionalLinkLayoutFn("getNativeLiveActivityPushToStartToken");
      if (!getPushToStart) return;
      const startToken = await getPushToStart();
      if (!startToken || disposed || globalGeneration !== startGlobal) return;

      const currentBundle = readBundle();
      const existing = currentBundle.pushToStartAuth;
      // Device-scoped auth: NEVER rotate grant merely because the user switched computers.
      // Only rotate on account change, serviceUrl change, logout, or server HTTP 410.
      const matching = Boolean(existing && existing.owner === owner && existing.serviceUrl === pushURL);
      if (existing && !matching) {
        void revokePushToStart(existing);
      }
      const sameToken = Boolean(matching && existing!.token === startToken);
      const auth: SavedPushToStartAuth = matching
        ? {
            ...existing!,
            token: startToken,
            expiresAt: sameToken ? existing!.expiresAt : undefined,
            registeredAt: sameToken ? existing!.registeredAt : undefined,
          }
        : {
            deviceId: ensureDeviceId(),
            token: startToken,
            grant: randomHex(32),
            owner,
            serviceUrl: pushURL,
          };
      const hosts = matching ? currentBundle.pushToStartHosts : {};
      if (revalidate) auth.registeredAt = undefined;
      savePushToStartAuth(auth, hosts);

      const now = Date.now();
      const serverFresh =
        !revalidate &&
        sameToken &&
        (auth.expiresAt ?? 0) > now &&
        now - (auth.registeredAt ?? 0) < PUSH_TO_START_RESYNC_MS;
      if (!serverFresh) {
        const authToken = await useAccount.getState().token();
        if (!authToken || disposed || globalGeneration !== startGlobal || useAccount.getState().session?.userId !== owner) {
          return;
        }
        try {
          const response = await fetch(`${pushURL}/v1/push-to-start/${encodeURIComponent(auth.deviceId)}`, {
            method: "PUT",
            headers: { Authorization: `Bearer ${authToken}`, "content-type": "application/json" },
            body: JSON.stringify({ token: auth.token, grant: auth.grant, platform: "ios" }),
            signal: AbortSignal.timeout(10_000),
          });
          // Strictly require 2xx — NEVER treat HTTP 404 or other non-2xx as registered.
          if (!response.ok) {
            if (response.status === 410) {
              savePushToStartAuth(undefined, {});
              mirrorPushToStartAuth(undefined);
            }
            lastError = localText({ zh: `自动拉起注册失败 (HTTP ${response.status})`, en: `Auto start registration failed (HTTP ${response.status})`, ja: `自動起動の登録に失敗しました (HTTP ${response.status})` });
            return;
          }
          const result = (await response.json()) as { expiresAt?: number };
          if (Number.isSafeInteger(result.expiresAt) && result.expiresAt! > Date.now()) {
            auth.expiresAt = result.expiresAt;
          }
        } catch {
          lastError = localText({ zh: "无法连接实时活动推送服务", en: "Can't reach the Live Activity push service", ja: "ライブアクティビティのプッシュサービスに接続できません" });
          return;
        }
        if (!auth.expiresAt || auth.expiresAt <= Date.now()) {
          auth.expiresAt = Date.now() + 24 * 3_600_000;
        }
        auth.registeredAt = Date.now();
        lastError = undefined;
      }
      if (useAccount.getState().session?.userId !== owner || globalGeneration !== startGlobal) {
        void revokePushToStart(auth);
        return;
      }
      if (disposed) return;
      savePushToStartAuth(auth);
      mirrorPushToStartAuth(auth);

      const gHash = hashGrant(auth.grant);
      const syncNow = Date.now();
      const needsHostSync = (targetKey: string): boolean => {
        const ledger = readBundle().pushToStartHosts[targetKey];
        if (!ledger) return true;
        if (ledger.token !== auth.token || ledger.grantHash !== gHash) return true;
        if ((ledger.locale ?? "zh") !== locale) return true;
        if (ledger.expiresAt <= syncNow) return true;
        if (syncNow - ledger.syncedAt > PUSH_TO_START_RESYNC_MS) return true;
        return false;
      };

      // 1. Hand off to the currently selected computer when online.
      if (computerKey && link.status === "online") {
        const signature = `pushToStart:${computerKey}:${auth.token}:${gHash}`;
        const throttled = !revalidate && Date.now() - (handedOff.get(signature) ?? 0) < 30_000;
        if (!throttled && (revalidate || needsHostSync(computerKey))) {
          await link.call("liveActivities.registerPushToStart", {
            deviceId: auth.deviceId,
            pushToStartToken: auth.token,
            platform: "ios",
            serviceUrl: pushURL,
            grant: auth.grant,
            expiresAt: auth.expiresAt!,
            computerKey,
            locale,
          });
          if (disposed || globalGeneration !== startGlobal) return;
          const syncedAt = Date.now();
          savePushToStartHost(computerKey, {
            token: auth.token,
            grantHash: gHash,
            expiresAt: auth.expiresAt!,
            syncedAt,
            locale,
          });
          handedOff.set(signature, syncedAt);
        }
      }

      // 2. Fan out `liveActivities.registerPushToStart` to all other known/online computers
      //    using the SAME device-scoped grant so switching computers never breaks background start.
      const { computers: knownComputers, relayStatus } = getKnownComputersState();
      const fanoutTargets = knownComputers.filter((item) => {
        if (!item.key || item.key === computerKey) return false;
        if (item.kind === "relay") {
          const gwStatus = relayStatus[item.gateway];
          if (!item.machine.online || (gwStatus !== undefined && gwStatus !== "online")) return false;
        } else if (!item.url) {
          return false;
        }
        if (!needsHostSync(item.key)) return false;
        return Date.now() - (fanoutAttemptedAt.get(item.key) ?? 0) >= 30_000;
      });
      if (fanoutTargets.length > 0 && !disposed && globalGeneration === startGlobal) {
        const concurrency = 2;
        let cursor = 0;
        const worker = async () => {
          while (cursor < fanoutTargets.length && !disposed && globalGeneration === startGlobal) {
            const target = fanoutTargets[cursor++]!;
            fanoutAttemptedAt.set(target.key, Date.now());
            try {
              await callTransientComputer(
                target,
                "liveActivities.registerPushToStart",
                {
                  deviceId: auth.deviceId,
                  pushToStartToken: auth.token,
                  platform: "ios",
                  serviceUrl: pushURL,
                  grant: auth.grant,
                  expiresAt: auth.expiresAt!,
                  computerKey: target.key,
                  locale,
                },
                TRANSIENT_TUNNEL_TIMEOUT_MS,
              );
              if (!disposed && globalGeneration === startGlobal) {
                savePushToStartHost(target.key, {
                  token: auth.token,
                  grantHash: gHash,
                  expiresAt: auth.expiresAt!,
                  syncedAt: Date.now(),
                  locale,
                });
              }
            } catch {
              /* Unreachable background computer will lazily sync next time it connects. */
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, fanoutTargets.length) }, () => worker()));
      }
    };

    const check = async () => {
      if (disposed) return;
      if (busy) {
        pending = true;
        return;
      }
      busy = true;
      const startGlobal = globalGeneration;
      const startActivityGens = new Map(activityGenerations);
      try {
        await reset;
        const listedBefore = await rotateExpiringActivities(startGlobal);
        if (disposed || globalGeneration !== startGlobal) return;
        const createdAtById = new Map((listedBefore ?? []).map((item) => [item.activityId, item.createdAt]));
        const nativeActivities = await linkLayout.getNativeLiveActivityRegistrations();
        if (disposed || globalGeneration !== startGlobal) return;
        for (const native of nativeActivities) {
          const startActivity = startActivityGens.get(native.activityId) ?? 0;
          const invalidated = () =>
            globalGeneration !== startGlobal ||
            (activityGenerations.get(native.activityId) ?? 0) !== startActivity ||
            isEnded(native.activityId);
          try {
            if (invalidated()) continue;
            const saved = records().find((record) => record.activityId === native.activityId);
            const currentComputer = native.computerKey === computerKey;
            const knownTarget = currentComputer ? undefined : findKnownComputer(native.computerKey);
            // Do not register an unknown activity belonging to an unrecognized computer.
            if (!currentComputer && !knownTarget && !saved) {
              void releaseBgTask?.(native.activityId);
              continue;
            }
            // A push-to-start activity woken while suspended may arrive while the E2E link is
            // dead (half-open zombie TCP socket) or still reconnecting: probe/wake right away
            // AND register the new activity token with the push service so Host handoff completes.
            const inBackground = AppState.currentState !== "active";
            if (currentComputer) {
              try {
                if (link.status !== "online") {
                  computersModule.reconnectRelays(inBackground ? { force: true } : undefined);
                  (link as { reconnectNow?: (force?: boolean) => void }).reconnectNow?.(inBackground);
                } else if (inBackground) {
                  const probeFn = (link as { probe?: (timeoutMs?: number, options?: { reconnect?: boolean }) => Promise<boolean> }).probe;
                  if (typeof probeFn === "function") {
                    const alive = await Promise.resolve(probeFn.call(link, 1500, { reconnect: false })).catch(() => false);
                    if (!alive) {
                      computersModule.reconnectRelays({ force: true });
                      (link as { reconnectNow?: (force?: boolean) => void }).reconnectNow?.(true);
                    }
                  }
                }
              } catch {
                /* Best-effort wakeup during background registration. */
              }
            } else if (!currentComputer && knownTarget) {
              try {
                computersModule.reconnectRelays();
              } catch {
                /* Best-effort relay wakeup for non-selected computer transient tunnel. */
              }
            }
            const deviceId = ensureDeviceId();
            const matching =
              saved?.activityId === native.activityId &&
              saved.computerKey === native.computerKey &&
              saved.owner === owner &&
              saved.serviceUrl === pushURL;
            if (saved && !matching) void revoke(saved);
            const sameToken = matching && saved.token === native.token;
            const record: SavedRegistration = matching
              ? {
                  ...saved,
                  token: native.token,
                  createdAt: saved.createdAt ?? createdAtById.get(native.activityId),
                  expiresAt: sameToken ? saved.expiresAt : undefined,
                  registeredAt: sameToken ? saved.registeredAt : undefined,
                }
              : {
                  ...native,
                  grant: randomHex(32),
                  owner,
                  serviceUrl: pushURL,
                  createdAt: createdAtById.get(native.activityId) ?? Date.now(),
                  pendingHostSubscribe: true,
                };
            const signature = `${record.activityId}:${record.token}`;
            if (!revalidate && !record.pendingHostSubscribe && Date.now() - (handedOff.get(signature) ?? 0) < 30_000) {
              continue;
            }
            // Persist before the request, so a lost response can retry the same grant.
            if (revalidate) record.registeredAt = undefined;
            save(record);
            // A brief socket reconnect must not discard a completed registration or
            // wait for account verification again before handing the grant to Host.
            const registered =
              !revalidate &&
              sameToken &&
              (record.expiresAt ?? 0) > Date.now() &&
              Date.now() - (record.registeredAt ?? 0) < PUSH_TO_START_RESYNC_MS;
            if (!registered) {
              if (invalidated()) {
                void revoke(record);
                void releaseBgTask?.(record.activityId);
                continue;
              }
              const ok = await registerActivityWithServer(record, deviceId, startGlobal);
              if (disposed || globalGeneration !== startGlobal) {
                if (useAccount.getState().session?.userId !== owner) void revoke(record);
                return;
              }
              if (!ok) {
                if (!currentComputer || inBackground) void releaseBgTask?.(record.activityId);
                continue;
              }
            }
            if (useAccount.getState().session?.userId !== owner || globalGeneration !== startGlobal) {
              void revoke(record);
              void releaseBgTask?.(record.activityId);
              return;
            }
            if (invalidated()) {
              void revoke(record);
              void releaseBgTask?.(record.activityId);
              continue;
            }
            if (disposed) return;
            save(record);

            const subscribePayload = {
              activityId: record.activityId,
              computerKey: record.computerKey,
              serviceUrl: pushURL,
              grant: record.grant,
              expiresAt: record.expiresAt!,
              deviceId,
              locale,
            };
            if (currentComputer && (link.status === "online" || inBackground)) {
              record.pendingHostSubscribe = true;
              save(record);
              try {
                await (inBackground
                  ? link.call("liveActivities.subscribe", subscribePayload, TRANSIENT_TUNNEL_TIMEOUT_MS)
                  : link.call("liveActivities.subscribe", subscribePayload));
                if (disposed || globalGeneration !== startGlobal) return;
                if (invalidated()) continue;
                record.pendingHostSubscribe = false;
                save(record);
                await linkLayout.setNativeLiveActivityPushReady(record.activityId);
                handedOff.set(signature, Date.now());
              } catch {
                void releaseBgTask?.(record.activityId);
              }
            } else if (currentComputer) {
              record.pendingHostSubscribe = true;
              save(record);
            } else if (knownTarget) {
              // Non-selected computer push-to-start: subscribe via bounded 12s transient tunnel,
              // mark push ready on success, and always release background task on timeout/error.
              record.pendingHostSubscribe = true;
              save(record);
              try {
                await callTransientComputer(
                  knownTarget,
                  "liveActivities.subscribe",
                  subscribePayload,
                  TRANSIENT_TUNNEL_TIMEOUT_MS,
                );
                if (disposed || globalGeneration !== startGlobal) return;
                if (invalidated()) continue;
                record.pendingHostSubscribe = false;
                save(record);
                await linkLayout.setNativeLiveActivityPushReady(record.activityId);
                handedOff.set(signature, Date.now());
              } catch {
                // Keep pendingHostSubscribe=true so the next connection retries cleanly.
                void releaseBgTask?.(record.activityId);
              }
            } else {
              // Saved activity for a computer not currently in the known list: keep push token fresh
              // without forwarding its grant to the selected host.
              handedOff.set(signature, Date.now());
              void releaseBgTask?.(record.activityId);
            }
          } catch {
            /* One unreachable computer must not block the others; never leak background tasks. */
            void releaseBgTask?.(native.activityId);
          }
        }
        let finalListed = listedBefore;
        if (expired410Ids.size > 0 && AppState.currentState === "active" && !disposed && globalGeneration === startGlobal) {
          finalListed = await rotateExpiringActivities(startGlobal);
        }
        try {
          await syncPushToStart(startGlobal);
        } catch {
          /* Push-to-start failure never blocks active Live Activity updates. */
        }
        revalidate = false;
        await updateObservableStatus(finalListed);
      } catch {
        /* Retry while foregrounded; never print tokens or grants. */
      } finally {
        busy = false;
        if (pending) {
          pending = false;
          void check();
        }
      }
    };
    const off = linkLayout.subscribeNativeLiveActivityTokens((event) => {
      if (event.ended) {
        if (event.activityId) {
          // Scope invalidation strictly to this activityId so ending activity #1
          // never cancels or revokes an in-flight registration for activity #2.
          activityGenerations.set(event.activityId, (activityGenerations.get(event.activityId) ?? 0) + 1);
          markEnded(event.activityId);
          expired410Ids.delete(event.activityId);
          void releaseBgTask?.(event.activityId);
          for (const key of [...handedOff.keys()]) {
            if (key.startsWith(`${event.activityId}:`)) handedOff.delete(key);
          }
        } else {
          globalGeneration++;
          handedOff.clear();
        }
        const removed = removeRecords((item) => !event.activityId || item.activityId === event.activityId);
        for (const record of removed) {
          markEnded(record.activityId);
          void revoke(record);
          if (record.computerKey === computerKey) {
            void link.call("liveActivities.unsubscribe", { activityId: record.activityId }).catch(() => {});
          }
        }
        void updateObservableStatus();
      } else {
        handedOff.clear();
        void check();
      }
    });
    let offStart = () => {};
    try {
      if ("subscribeNativeLiveActivityPushToStartToken" in linkLayout && linkLayout.subscribeNativeLiveActivityPushToStartToken) {
        offStart = linkLayout.subscribeNativeLiveActivityPushToStartToken(() => {
          handedOff.clear();
          fanoutAttemptedAt.clear();
          void check();
        });
      }
    } catch {
      /* Partial test mocks without pushToStart exports remain supported. */
    }
    const offOnline = link.onOnline(() => {
      handedOff.clear();
      void check();
    });
    let offComputers = () => {};
    try {
      const useComputers = "useComputers" in computersModule ? computersModule.useComputers : undefined;
      if (useComputers?.subscribe) {
        offComputers = useComputers.subscribe((state, prev) => {
          if (state.live !== prev.live || state.relayStatus !== prev.relayStatus) {
            void check();
          }
        });
      }
    } catch {
      /* Partial test mocks without useComputers store remain supported. */
    }
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        handedOff.clear();
        revalidate = true;
        void check();
      }
    });
    const timer = setInterval(() => {
      if (AppState.currentState === "active") void check();
    }, 20_000);
    void check();
    return () => {
      disposed = true;
      off();
      offStart();
      offOnline();
      offComputers();
      appState.remove();
      clearInterval(timer);
    };
  }, [owner, computerKey, link, locale]);
}
