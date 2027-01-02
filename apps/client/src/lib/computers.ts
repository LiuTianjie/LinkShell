import { reportedComputerProfile } from "./computer-profile";
import Storage from "@/lib/storage";
import { Platform } from "react-native";
import * as Device from "expo-device";
import { create } from "zustand";
import { RELAY_PATH, RelayClient, type MachineEntry, type MachineInfo, type PublicIdentity, type RelaySocket, type RelayStatus } from "@linkshell/wire";
import { useAccount } from "./account";
import { deviceIdentity } from "./identity";
import { DEFAULT_HOST_URL } from "./settings";
import { localText } from "./locale-text";
import { clearAttachmentImageCaches } from "./image-cache";
import { outboxStorage } from "./outbox-db";
import { snapshotStorage } from "./snapshot-db";
import { createSocket } from "./socket";
import {
  annotateComputersWithLan,
  bindLanHostsSink,
  matchLanHostToComputer,
  normalizeDiscoveredLanHosts,
  type DiscoveredLanHost,
  type LanMatchReason,
} from "./lan-discovery";

export type { DiscoveredLanHost, LanMatchReason };
export {
  isLanDiscoveryAvailable,
  lanHostDisplayName,
  lanHostUrl,
  matchLanHostToComputer,
} from "./lan-discovery";

// Every computer this phone can reach: ones paired through a gateway, ones on
// the signed-in account (no pairing needed), and hosts on the LAN reached
// directly. Actions use the selected computer; project overviews can read several computers.

/** The gateway used for account sign-in. QR codes can name any other gateway. */
export const DEFAULT_GATEWAY = process.env.EXPO_PUBLIC_LINKSHELL_GATEWAY ?? "wss://gateway.itool.tech";

export type Computer =
  | {
      key: string;
      kind: "relay";
      gateway: string;
      machine: MachineEntry;
      lanUrl?: string;
      lanE2ee?: boolean;
      lanReachable?: boolean;
      lanDiscoveredUrl?: string;
      lanMatchedBy?: LanMatchReason;
    }
  | {
      key: string;
      kind: "direct";
      url: string;
      name: string;
      machine?: PublicIdentity;
      fallbackGateway?: string;
      lanReachable?: boolean;
      lanDiscoveredUrl?: string;
      lanMatchedBy?: LanMatchReason;
    };

export type ComputerProfile = Pick<MachineInfo, "platform" | "formFactor" | "hardwareModel">;
export type SavedComputerProfile = ComputerProfile & { peerId: string };

interface Saved {
  profiles?: Record<string, SavedComputerProfile>;
  relay: { gateway: string; machine: Omit<MachineEntry, "online"> }[];
  /** Last discovered account-only computers for the signed-in userId so cold starts resolve at 0ms. */
  accountMachines?: { userId: string; gateway: string; machines: Omit<MachineEntry, "online">[] };
  direct: { url: string; name: string; machine?: PublicIdentity; fallbackGateway?: string }[];
  /** Optional LAN WebSocket URLs bound by computer key or machine id for local Wi-Fi fast-path. */
  lanUrls?: Record<string, { url: string; e2ee?: boolean } | string>;
  selected?: string;
}

export function normalizeLanUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let candidate = trimmed;
  if (/^https?:\/\//i.test(candidate)) {
    candidate = candidate.replace(/^http/i, "ws");
  } else if (!/^wss?:\/\//i.test(candidate)) {
    candidate = `ws://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return undefined;
    if (!parsed.hostname) return undefined;
    if (!parsed.port && parsed.protocol === "ws:") {
      parsed.port = "7878";
    }
    const cleanPath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol}//${parsed.host}${cleanPath}${parsed.search}`;
  } catch {
    return undefined;
  }
}

function resolveSavedLan(
  lanUrls: Saved["lanUrls"],
  key: string,
  machineId: string,
): { lanUrl?: string; lanE2ee?: boolean } {
  if (!lanUrls) return {};
  const entry = lanUrls[key] ?? lanUrls[machineId];
  if (!entry) return {};
  if (typeof entry === "string") return { lanUrl: entry };
  return { lanUrl: entry.url, lanE2ee: entry.e2ee };
}

const KEY = "computers.v2";

function load(): Saved {
  try {
    const raw = Storage.getItemSync(KEY);
    if (raw) return JSON.parse(raw) as Saved;
  } catch {
    // Fall through to the default.
  }
  // Development builds start on a host on this Mac; a real install starts with none.
  return { relay: [], direct: __DEV__ ? [{ url: DEFAULT_HOST_URL, name: "本机开发" }] : [] };
}

function persist(saved: Saved): void {
  try {
    Storage.setItemSync(KEY, JSON.stringify(saved));
  } catch {
    // The list is rebuilt from the gateway on the next launch anyway.
  }
}

/** A change that only the gateway can make was asked for while it is out of reach. */
export class GatewayUnreachable extends Error {
  constructor() {
    super(localText({ zh: "连不上网关", en: "Can't reach the gateway", ja: "ゲートウェイに接続できません" }));
    this.name = "GatewayUnreachable";
  }
}

export function relayKey(gateway: string, machineId: string): string {
  return `${gateway}#${machineId}`;
}

/** Keychain storage key for a computer's access-password unlock token. */
export function accessTokenSecretKey(computerKey: string): string {
  return `linkshell.access.${computerKey.replace(/[^A-Za-z0-9._-]/g, "_")}`;
}

/** Best-effort removal of a computer's cached access-password unlock token and saved OS lock-screen password from Keychain. */
function clearComputerAccessToken(computerKey: string): void {
  if (!computerKey || computerKey === "none") return;
  void import("./secure")
    .then(({ deleteSecret }) => deleteSecret(accessTokenSecretKey(computerKey)))
    .catch(() => {});
  void import("./desktop-unlock")
    .then(({ clearDesktopUnlockPassword }) => clearDesktopUnlockPassword(computerKey))
    .catch(() => {});
}

function normalizeGateway(url: string): string {
  return url.trim().replace(/\/+$/, "").replace(/^http/, "ws");
}

// ── gateway connections ──────────────────────────────────────────────

const relays = new Map<string, RelayClient>();
const relayAccounts = new Map<string, string | undefined>();
const discoveryRequests = new Map<string, number>();
type DiscoveryStatus = "loading" | "ready" | "failed" | "refused";

export interface RelayPresenceWakeEvent {
  gateway: string;
  machineId?: string;
}

const presenceWakeListeners = new Set<(event: RelayPresenceWakeEvent) => void>();

/**
 * Fires immediately when a gateway socket comes online or announces a computer as online,
 * letting pooled `HostLink`s skip 15–60s backoff timers and reconnect right away.
 */
export function onRelayPresenceWake(listener: (event: RelayPresenceWakeEvent) => void): () => void {
  presenceWakeListeners.add(listener);
  return () => {
    presenceWakeListeners.delete(listener);
  };
}

function notifyPresenceWake(event: RelayPresenceWakeEvent): void {
  for (const listener of [...presenceWakeListeners]) {
    try {
      listener(event);
    } catch {
      // Isolate individual listeners.
    }
  }
}

function discoveryFailure(code?: string): "failed" | "refused" {
  return !code || ["offline", "timeout", "disconnected", "connect_failed", "closed"].includes(code) ? "failed" : "refused";
}

function deviceName(): string {
  return Device.deviceName ?? Device.modelName ?? (Platform.OS === "ios" ? "iPhone" : "Android");
}

/** The gateway connection for `gateway`, started on first use. */
export function relayFor(gateway: string): RelayClient {
  const url = normalizeGateway(gateway);
  let relay = relays.get(url);
  if (relay) return relay;
  relay = new RelayClient({
    url: url + RELAY_PATH,
    identity: deviceIdentity(),
    role: "device",
    name: deviceName(),
    platform: Platform.OS,
    // The account token only ever goes to the default gateway, never to one a QR code named.
    token: url === normalizeGateway(DEFAULT_GATEWAY) ? () => useAccount.getState().token() : undefined,
    // The same socket choice as direct connections: native, proxy-free for LAN gateways.
    createSocket: (target) => createSocket(target) as unknown as RelaySocket,
  });
  relays.set(url, relay);
  relayAccounts.set(url, url === normalizeGateway(DEFAULT_GATEWAY) ? useAccount.getState().session?.userId : undefined);
  const current = () => relays.get(url) === relay && (url !== normalizeGateway(DEFAULT_GATEWAY) || relayAccounts.get(url) === useAccount.getState().session?.userId);
  const refresh = () => { if (current()) void useComputers.getState().refresh(url); };
  relay.onStatus((status, error) => {
    if (!current()) return;
    useComputers.setState((state) => {
      const nextMembership = { ...state.relayMembershipActive };
      if (status === "online") {
        if (relay.account?.membershipActive !== undefined) nextMembership[url] = relay.account.membershipActive;
        else delete nextMembership[url];
      }
      return {
        relayStatus: { ...state.relayStatus, [url]: status },
        relayMembershipActive: nextMembership,
        ...(status === "offline" || status === "stopped"
          ? { discovery: { ...state.discovery, [url]: discoveryFailure(error?.code) } }
          : {}),
      };
    });
    if (status === "online") {
      refresh();
      notifyPresenceWake({ gateway: url });
    }
  });
  relay.on("presence", ({ id, online }) => {
    if (!current()) return;
    // A computer that just joined the account is announced before this list knows it.
    if (online && !useComputers.getState().live[url]?.some((machine) => machine.id === id)) refresh();
    else useComputers.getState().setOnline(url, id, online);
    if (online) notifyPresenceWake({ gateway: url, machineId: id });
  });
  relay.on("machines.changed", refresh);
  relay.start();
  return relay;
}

/**
 * Lets go of a gateway nothing uses: one a pairing was tried at (a typo, a QR code from a gateway
 * that is gone) and that would otherwise keep reconnecting until the app was closed.
 */
export function dropRelayIfUnused(gateway: string): void {
  const url = normalizeGateway(gateway);
  const relay = relays.get(url);
  if (!relay) return;
  const { saved } = useComputers.getState();
  const used =
    saved.relay.some((entry) => entry.gateway === url) ||
    saved.direct.some((entry) => entry.fallbackGateway === url || (entry.machine && normalizeGateway(entry.url) === url)) ||
    // A LAN fast-path still saved keeps its relay (the intended fast path); a cleared or replaced one doesn't.
    Object.values(saved.lanUrls ?? {}).some((entry) => normalizeGateway(typeof entry === "string" ? entry : entry.url) === url) ||
    (url === normalizeGateway(DEFAULT_GATEWAY) && !!useAccount.getState().session);
  if (used) return;
  // Out of the map first: its last status is nobody's any more.
  relays.delete(url);
  relayAccounts.delete(url);
  relay.stop();
  useComputers.setState((state) => {
    const { [url]: _status, ...relayStatus } = state.relayStatus;
    const { [url]: _membership, ...relayMembershipActive } = state.relayMembershipActive;
    const { [url]: _discovery, ...discovery } = state.discovery;
    const { [url]: _live, ...live } = state.live;
    return { relayStatus, relayMembershipActive, discovery, live };
  });
}

export function reconnectRelays(options?: { force?: boolean }): void {
  for (const relay of relays.values()) relay.reconnectNow(options);
}

/** Back in the foreground: a gateway connection that looks open may have died meanwhile. */
export function probeRelays(timeoutMs = 1500): void {
  for (const relay of relays.values()) relay.probe(timeoutMs);
}

// ── store ────────────────────────────────────────────────────────────

interface ComputersState {
  saved: Saved;
  /** Live entries per gateway, from machines.list: paired and account machines. */
  live: Record<string, MachineEntry[]>;
  /** Live computers discovered on the local Wi-Fi network via native mDNS. */
  lanHosts: DiscoveredLanHost[];
  relayStatus: Record<string, RelayStatus>;
  /** Gateway-reported membership status per gateway URL (true/false when reported on `ready`). */
  relayMembershipActive: Record<string, boolean>;
  discovery: Record<string, DiscoveryStatus>;
  select(key: string): void;
  addPaired(gateway: string, machine: MachineEntry): string;
  addDirect(url: string, name: string, options?: { machine?: PublicIdentity; fallbackGateway?: string }): string;
  setLanUrl(keyOrMachineId: string, lanUrl: string | undefined, options?: { e2ee?: boolean }): void;
  clearLanUrl(keyOrMachineId: string): void;
  setLanHosts(hosts: DiscoveredLanHost[]): void;
  discoverLanHost(host: {
    url: string;
    name?: string;
    machineId?: string;
    fingerprint?: string;
    machine?: PublicIdentity;
    e2ee?: boolean;
  }): string;
  /**
   * Removes a computer from this phone's list. A paired one is unpaired; one that is here through
   * the account is taken off the account at the gateway (it comes back if it ever signs in again).
   * False when the gateway kept it: one from before it could forget an account's computer.
   */
  remove(key: string, options?: { localOnly?: boolean }): Promise<boolean>;
  refresh(gateway: string): Promise<void>;
  setOnline(gateway: string, id: string, online: boolean): void;
}

export const useComputers = create<ComputersState>((set, get) => ({
  saved: load(),
  live: {},
  lanHosts: [],
  relayStatus: {},
  relayMembershipActive: {},
  discovery: {},
  select(key) {
    const saved = { ...get().saved, selected: key };
    persist(saved);
    set({ saved });
  },
  addPaired(gateway, machine) {
    const url = normalizeGateway(gateway);
    const { online: _online, ...rest } = machine;
    const saved: Saved = {
      ...get().saved,
      relay: [...get().saved.relay.filter((entry) => !(entry.gateway === url && entry.machine.id === machine.id)), { gateway: url, machine: rest }],
    };
    persist(saved);
    // Known to be online right now (it just answered the pairing).
    set((state) => ({
      saved,
      live: { ...state.live, [url]: [...(state.live[url] ?? []).filter((entry) => entry.id !== machine.id), machine] },
    }));
    relayFor(url);
    void get().refresh(url);
    return relayKey(url, machine.id);
  },
  addDirect(rawUrl, name, options) {
    const url = normalizeLanUrl(rawUrl) ?? rawUrl.trim();
    const saved: Saved = {
      ...get().saved,
      direct: [
        ...get().saved.direct.filter((entry) => entry.url !== url),
        {
          url,
          name,
          ...(options?.machine ? { machine: options.machine } : {}),
          ...(options?.fallbackGateway ? { fallbackGateway: normalizeGateway(options.fallbackGateway) } : {}),
        },
      ],
    };
    persist(saved);
    set({ saved });
    return `direct:${url}`;
  },
  setLanUrl(keyOrMachineId, rawLanUrl, options) {
    const current = get().saved;
    const prevEntry = current.lanUrls?.[keyOrMachineId];
    const prevUrl = typeof prevEntry === "string" ? prevEntry : prevEntry?.url;
    const nextMap = { ...(current.lanUrls ?? {}) };
    let nextUrl: string | undefined;
    if (!rawLanUrl || !rawLanUrl.trim()) {
      delete nextMap[keyOrMachineId];
    } else {
      const normalized = normalizeLanUrl(rawLanUrl);
      if (!normalized) return;
      nextUrl = normalized;
      nextMap[keyOrMachineId] = options?.e2ee ? { url: normalized, e2ee: true } : normalized;
    }
    const saved: Saved = {
      ...current,
      lanUrls: Object.keys(nextMap).length > 0 ? nextMap : undefined,
    };
    persist(saved);
    set({ saved });
    if (prevUrl && prevUrl !== nextUrl) {
      dropRelayIfUnused(prevUrl);
    }
  },
  clearLanUrl(keyOrMachineId) {
    get().setLanUrl(keyOrMachineId, undefined);
  },
  setLanHosts(hosts) {
    const normalized = normalizeDiscoveredLanHosts(hosts);
    set((state) => {
      const prev = state.lanHosts;
      if (
        prev.length === normalized.length &&
        prev.every(
          (item, index) =>
            item.name === normalized[index]?.name &&
            item.host === normalized[index]?.host &&
            item.port === normalized[index]?.port &&
            item.machineId === normalized[index]?.machineId &&
            item.fingerprint === normalized[index]?.fingerprint &&
            item.displayName === normalized[index]?.displayName,
        )
      ) {
        return state;
      }
      return { lanHosts: normalized };
    });
  },
  discoverLanHost(host) {
    const normalized = normalizeLanUrl(host.url);
    if (!normalized) return "";
    const state = get();
    const all = listComputers(state);
    let parsedHost: string;
    let parsedPort: number;
    try {
      const parsed = new URL(normalized);
      parsedHost = parsed.hostname;
      parsedPort = Number(parsed.port || "7878");
    } catch {
      return "";
    }
    const probe: DiscoveredLanHost = {
      name: host.name?.trim() || parsedHost,
      host: parsedHost,
      port: parsedPort,
      machineId: host.machineId ?? host.machine?.id,
      fingerprint: host.fingerprint,
      displayName: host.name,
    };
    const matchingRelay = all.find(
      (item): item is Extract<Computer, { kind: "relay" }> =>
        item.kind === "relay" && Boolean(matchLanHostToComputer(probe, item)),
    );
    if (matchingRelay) {
      get().setLanUrl(matchingRelay.key, normalized, { e2ee: host.e2ee });
      return matchingRelay.key;
    }
    return get().addDirect(normalized, host.name?.trim() || "LAN Computer", {
      machine: host.machine,
    });
  },
  async remove(key, options) {
    const current = get().saved;
    const relayEntry = current.relay.find((entry) => relayKey(entry.gateway, entry.machine.id) === key);
    const directEntry = current.direct.find((entry) => `direct:${entry.url}` === key);
    // Unpairing happens at the gateway. Out of its reach, dropping the computer here would only
    // hide it until the next list brought it back, so it stays and the caller says why.
    const gatewayOf = relayEntry?.gateway ?? Object.entries(get().live).find(([gateway, machines]) => machines.some((entry) => relayKey(gateway, entry.id) === key))?.[0];
    // (`localOnly` is the way out for a gateway that is gone for good.)
    if (gatewayOf && !options?.localOnly && relayFor(gatewayOf).status !== "online") throw new GatewayUnreachable();
    if (relayEntry && !options?.localOnly) await relayFor(relayEntry.gateway).request("machines.forget", { machineId: relayEntry.machine.id }).catch(() => {});
    const nextLanUrls = current.lanUrls ? { ...current.lanUrls } : undefined;
    const removedLanUrls: string[] = [];
    if (nextLanUrls) {
      const byKey = nextLanUrls[key];
      if (byKey) removedLanUrls.push(typeof byKey === "string" ? byKey : byKey.url);
      delete nextLanUrls[key];
      if (relayEntry) {
        const byId = nextLanUrls[relayEntry.machine.id];
        if (byId) removedLanUrls.push(typeof byId === "string" ? byId : byId.url);
        delete nextLanUrls[relayEntry.machine.id];
      }
    }
    const nextAccountMachines = current.accountMachines
      ? {
          ...current.accountMachines,
          machines: current.accountMachines.machines.filter(
            (entry) => relayKey(current.accountMachines!.gateway, entry.id) !== key,
          ),
        }
      : undefined;
    const saved: Saved = {
      profiles: Object.fromEntries(Object.entries(current.profiles ?? {}).filter(([id]) => id !== key)),
      relay: current.relay.filter((entry) => relayKey(entry.gateway, entry.machine.id) !== key),
      ...(nextAccountMachines ? { accountMachines: nextAccountMachines } : {}),
      direct: current.direct.filter((entry) => `direct:${entry.url}` !== key),
      ...(nextLanUrls && Object.keys(nextLanUrls).length > 0 ? { lanUrls: nextLanUrls } : {}),
      selected: current.selected === key ? undefined : current.selected,
    };
    persist(saved);
    snapshotStorage.clear(key);
    outboxStorage.clear(key);
    clearAttachmentImageCaches(key);
    clearComputerAccessToken(key);
    for (const oldLan of removedLanUrls) dropRelayIfUnused(oldLan);
    set((state) => ({
      saved,
      ...(relayEntry
        ? {
            live: {
              ...state.live,
              [relayEntry.gateway]: (state.live[relayEntry.gateway] ?? []).filter(
                (entry) => entry.id !== relayEntry.machine.id,
              ),
            },
          }
        : {}),
    }));
    if (relayEntry) {
      dropRelayIfUnused(relayEntry.gateway);
      return true;
    }
    if (directEntry?.fallbackGateway) {
      dropRelayIfUnused(directEntry.fallbackGateway);
    }
    // Not paired, so here through the account: only the gateway can forget it.
    for (const [gateway, machines] of Object.entries(get().live)) {
      const machine = machines.find((entry) => relayKey(gateway, entry.id) === key);
      if (!machine) continue;
      await relayFor(gateway).request("machines.forget", { machineId: machine.id }).catch(() => {});
      await get().refresh(gateway);
      const removed = !(get().live[gateway] ?? []).some((entry) => entry.id === machine.id);
      if (removed) dropRelayIfUnused(gateway);
      return removed;
    }
    return true;
  },
  async refresh(gateway) {
    gateway = normalizeGateway(gateway);
    const relay = relayFor(gateway);
    const currentAccount = () => gateway !== normalizeGateway(DEFAULT_GATEWAY) || relayAccounts.get(gateway) === useAccount.getState().session?.userId;
    if (!currentAccount()) return;
    const request = (discoveryRequests.get(gateway) ?? 0) + 1;
    discoveryRequests.set(gateway, request);
    const current = () => relays.get(gateway) === relay && discoveryRequests.get(gateway) === request && currentAccount();
    set((state) => ({ discovery: { ...state.discovery, [gateway]: "loading" } }));
    try {
      const { machines } = await relay.request("machines.list", {});
      if (!current()) return;
      const accountId = gateway === normalizeGateway(DEFAULT_GATEWAY) ? useAccount.getState().session?.userId : undefined;
      const accountMatches = !!accountId && relay.account?.userId === accountId;
      // Signing out while offline can leave the gateway's old account binding intact.
      // Only a matching authenticated account may restore its account-only computers.
      const visibleMachines = machines.filter((machine) => machine.via === "paired" || accountMatches);
      let nextSaved: Saved | undefined;
      if (accountMatches && accountId) {
        const accountOnly = visibleMachines
          .filter((machine) => machine.via === "account")
          .map(({ online: _online, ...rest }) => rest);
        const prev = get().saved.accountMachines;
        const unchanged =
          prev?.userId === accountId &&
          prev.gateway === gateway &&
          prev.machines.length === accountOnly.length &&
          prev.machines.every(
            (item, idx) =>
              item.id === accountOnly[idx]?.id &&
              item.name === accountOnly[idx]?.name &&
              item.signKey === accountOnly[idx]?.signKey &&
              item.boxKey === accountOnly[idx]?.boxKey,
          );
        if (!unchanged) {
          nextSaved = { ...get().saved, accountMachines: { userId: accountId, gateway, machines: accountOnly } };
          persist(nextSaved);
        }
      }
      set((state) => ({
        ...(nextSaved ? { saved: nextSaved } : {}),
        live: { ...state.live, [gateway]: visibleMachines },
        discovery: { ...state.discovery, [gateway]: accountId && !accountMatches ? "refused" : "ready" },
      }));
    } catch (error) {
      // Stays as it was; presence events keep it current.
      const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
      if (current()) set((state) => ({ discovery: { ...state.discovery, [gateway]:
        state.discovery[gateway] === "refused" ? "refused" : discoveryFailure(relay.lastError?.code ?? code),
      } }));
    }
  },
  setOnline(gateway, id, online) {
    set((state) => ({
      live: { ...state.live, [gateway]: (state.live[gateway] ?? []).map((machine) => (machine.id === id ? { ...machine, online } : machine)) },
    }));
  },
}));

/** Starts the gateway connections this phone needs: saved computers' gateways, and the account's. */
export function startRelays(): void {
  const { saved } = useComputers.getState();
  for (const entry of saved.relay) relayFor(entry.gateway);
  if (useAccount.getState().session) relayFor(DEFAULT_GATEWAY);
}

/** A healthy gateway can still time out on machines.list, so retry the query too. */
export function retryComputerDiscovery(): void {
  startRelays();
  for (const [gateway, relay] of relays) {
    if (relay.status === "online") void useComputers.getState().refresh(gateway);
    else relay.reconnectNow();
  }
}

// Signing in or out changes which machines the default gateway offers.
useAccount.subscribe((state, previous) => {
  if (Boolean(state.session) === Boolean(previous.session) && state.session?.userId === previous.session?.userId) return;
  const url = normalizeGateway(DEFAULT_GATEWAY);
  const relay = relays.get(url);
  // Account-only computers must disappear immediately, before account.leave can wait on the
  // network. Saved pairings still come from their trusted keys and remain available.
  discoveryRequests.set(url, (discoveryRequests.get(url) ?? 0) + 1);
  const currentState = useComputers.getState();
  const currentSaved = currentState.saved;
  const pairedKeys = new Set(currentSaved.relay.map((entry) => relayKey(entry.gateway, entry.machine.id)));
  const accountComputerKeys = new Set<string>();
  if (currentSaved.accountMachines) {
    for (const machine of currentSaved.accountMachines.machines) {
      const key = relayKey(currentSaved.accountMachines.gateway, machine.id);
      if (!pairedKeys.has(key)) accountComputerKeys.add(key);
    }
  }
  for (const machine of currentState.live[url] ?? []) {
    if (machine.via === "account") {
      const key = relayKey(url, machine.id);
      if (!pairedKeys.has(key)) accountComputerKeys.add(key);
    }
  }
  for (const key of accountComputerKeys) {
    snapshotStorage.clear(key);
    outboxStorage.clear(key);
    clearAttachmentImageCaches(key);
    clearComputerAccessToken(key);
  }
  clearAttachmentImageCaches();
  if (currentSaved.accountMachines) {
    const { accountMachines: _removed, ...cleanedSaved } = currentSaved;
    persist(cleanedSaved);
    useComputers.setState((current) => ({
      saved: cleanedSaved,
      live: { ...current.live, [url]: [] },
      discovery: { ...current.discovery, [url]: "loading" },
    }));
  } else {
    useComputers.setState((current) => ({ live: { ...current.live, [url]: [] }, discovery: { ...current.discovery, [url]: "loading" } }));
  }
  if (!relay) {
    if (state.session || useComputers.getState().saved.relay.some((entry) => entry.gateway === url)) relayFor(url);
    return;
  }
  // Signed out (or the session ended on the server): the gateway keeps a phone on its account
  // through a missing or failed token, so it is told. Gateways from before `account.leave`
  // answer unknown_method, and keep it as they always did.
  const leaving = previous.session && !state.session ? relay.request("account.leave", {}, 5000).catch(() => undefined) : Promise.resolve(undefined);
  void leaving.then(() => {
    if (relays.get(url) !== relay) return;
    // Reconnect so the gateway sees (or forgets) the account.
    relay.stop();
    relays.delete(url);
    relayAccounts.delete(url);
    if (useAccount.getState().session || useComputers.getState().saved.relay.some((entry) => entry.gateway === url)) relayFor(url);
  });
});

/** Account computers are discovered after startup; an empty list before that is not onboarding. */
export function useComputerDiscovery(): DiscoveryStatus {
  const signedIn = useAccount((state) => !!state.session);
  return useComputers((state) => {
    const gateways = new Set(state.saved.relay.map((entry) => entry.gateway));
    if (signedIn) gateways.add(normalizeGateway(DEFAULT_GATEWAY));
    const states = [...gateways].map((gateway) => state.discovery[gateway]);
    if (states.some((status) => status === "refused")) return "refused";
    if (states.some((status) => status === undefined || status === "loading")) return "loading";
    return states.some((status) => status === "failed") ? "failed" : "ready";
  });
}

/** All computers, merged: saved paired ones (with live status), account ones, direct hosts, and optional LAN reachability hints. */
export function listComputers(
  state: Pick<ComputersState, "saved" | "live"> & {
    lanHosts?: readonly DiscoveredLanHost[];
    discovery?: Record<string, DiscoveryStatus>;
  },
): Computer[] {
  const out: Computer[] = [];
  const seen = new Set<string>();
  for (const entry of state.saved.relay) {
    const key = relayKey(entry.gateway, entry.machine.id);
    const live = state.live[entry.gateway]?.find((machine) => machine.id === entry.machine.id);
    // The signing key is the one pairing checked against the QR code, never what the gateway lists
    // now: a gateway that swapped it could otherwise stand in for the computer. (The box key may
    // come from the gateway: a wrong one only makes the signed handshake fail.) One listed with
    // another signing key is shown offline.
    const same = live && live.signKey === entry.machine.signKey;
    const machine = live && same ? live : { ...entry.machine, ...(live ? { name: live.name } : {}), online: false };
    const lan = resolveSavedLan(state.saved.lanUrls, key, machine.id);
    out.push({ key, kind: "relay", gateway: entry.gateway, machine, ...(lan.lanUrl ? { lanUrl: lan.lanUrl } : {}), ...(lan.lanE2ee ? { lanE2ee: true } : {}) });
    seen.add(key);
  }
  for (const [gateway, machines] of Object.entries(state.live)) {
    for (const machine of machines) {
      const key = relayKey(gateway, machine.id);
      if (!seen.has(key)) {
        const lan = resolveSavedLan(state.saved.lanUrls, key, machine.id);
        out.push({ key, kind: "relay", gateway, machine, ...(lan.lanUrl ? { lanUrl: lan.lanUrl } : {}), ...(lan.lanE2ee ? { lanE2ee: true } : {}) });
      }
      seen.add(key);
    }
  }
  const acct = state.saved.accountMachines;
  const activeUserId = useAccount.getState?.()?.session?.userId;
  const gwDiscovery = acct ? (state.discovery?.[acct.gateway] ?? useComputers.getState?.()?.discovery?.[acct.gateway]) : undefined;
  if (acct && activeUserId && acct.userId === activeUserId && gwDiscovery !== "ready" && gwDiscovery !== "refused") {
    for (const entry of acct.machines) {
      const key = relayKey(acct.gateway, entry.id);
      if (!seen.has(key)) {
        const lan = resolveSavedLan(state.saved.lanUrls, key, entry.id);
        out.push({
          key,
          kind: "relay",
          gateway: acct.gateway,
          machine: { ...entry, online: false },
          ...(lan.lanUrl ? { lanUrl: lan.lanUrl } : {}),
          ...(lan.lanE2ee ? { lanE2ee: true } : {}),
        });
        seen.add(key);
      }
    }
  }
  for (const entry of state.saved.direct) {
    out.push({
      key: `direct:${entry.url}`,
      kind: "direct",
      url: entry.url,
      name: entry.name,
      ...(entry.machine ? { machine: entry.machine } : {}),
      ...(entry.fallbackGateway ? { fallbackGateway: entry.fallbackGateway } : {}),
    });
  }
  if (!state.lanHosts?.length) return out;
  return annotateComputersWithLan(out, state.lanHosts);
}

/** True when `saved.selected` refers to an account-only computer whose gateway list has not settled yet. */
export function isAwaitingSelectedAccountComputer(
  state: Pick<ComputersState, "saved" | "live"> & {
    lanHosts?: readonly DiscoveredLanHost[];
    discovery?: Record<string, DiscoveryStatus>;
  },
  signedIn?: boolean,
): boolean {
  const selectedKey = state.saved.selected;
  if (!selectedKey || !state.discovery) return false;
  if (selectedKey.startsWith("direct:")) return false;
  const hash = selectedKey.indexOf("#");
  if (hash <= 0) return false;
  const all = listComputers(state);
  if (all.some((computer) => computer.key === selectedKey)) return false;
  const isSignedIn = signedIn ?? Boolean(useAccount.getState?.()?.session);
  if (!isSignedIn) return false;
  const selectedGateway = normalizeGateway(selectedKey.slice(0, hash));
  if (selectedGateway !== normalizeGateway(DEFAULT_GATEWAY)) return false;
  const status = state.discovery[selectedGateway];
  return status === undefined || status === "loading";
}

/** The selected computer, or the best default: an online one, else the first. */
export function selectedComputer(
  state: Pick<ComputersState, "saved" | "live"> & {
    lanHosts?: readonly DiscoveredLanHost[];
    discovery?: Record<string, DiscoveryStatus>;
  },
  options?: { signedIn?: boolean },
): Computer | undefined {
  const all = listComputers(state);
  const selectedKey = state.saved.selected;
  if (selectedKey) {
    const exact = all.find((computer) => computer.key === selectedKey);
    if (exact) return exact;
    if (isAwaitingSelectedAccountComputer(state, options?.signedIn)) {
      return undefined;
    }
  }
  return (
    all.find((computer) => computer.kind === "relay" && computer.machine.online) ??
    all[0]
  );
}

bindLanHostsSink((hosts) => useComputers.getState().setLanHosts(hosts));

/** Store only display metadata; the paired signing key and selected connection stay intact. */
export function rememberComputerProfile(computer: Computer, machine: MachineInfo): void {
  const peerId = computer.machine?.id;
  if (machine.locked || !peerId) return;
  const key = computer.key;
  const { saved } = useComputers.getState();
  const old = saved.profiles?.[key];
  const profile = reportedComputerProfile(machine);
  if (old?.peerId === peerId && old.platform === profile.platform && old.formFactor === profile.formFactor &&
      old.hardwareModel?.family === profile.hardwareModel?.family && old.hardwareModel?.productName === profile.hardwareModel?.productName &&
      old.hardwareModel?.artworkId === profile.hardwareModel?.artworkId) return;
  const next = { ...saved, profiles: { ...saved.profiles, [key]: { ...profile, peerId } } };
  persist(next);
  useComputers.setState({ saved: next });
}

export function updateComputerName(computer: Computer, name: string, namingConfigured?: boolean): void {
  const state = useComputers.getState();
  let changed = false;
  const updateMachine = <T extends { name: string; namingConfigured?: boolean }>(machine: T): T => {
    if (machine.name === name && (!namingConfigured || machine.namingConfigured)) return machine;
    changed = true;
    return { ...machine, name, ...(namingConfigured || machine.namingConfigured ? { namingConfigured: true } : {}) };
  };
  const saved: Saved = computer.kind === "direct" ? { ...state.saved,
    direct: state.saved.direct.map((entry) => entry.url === computer.url ? updateMachine(entry) : entry),
  } : { ...state.saved,
    relay: state.saved.relay.map((entry) => entry.gateway === computer.gateway && entry.machine.id === computer.machine.id
      ? { ...entry, machine: updateMachine(entry.machine) } : entry),
  };
  const live = computer.kind === "relay" ? { ...state.live,
    [computer.gateway]: (state.live[computer.gateway] ?? []).map((machine) => machine.id === computer.machine.id
      ? updateMachine(machine) : machine),
  } : state.live;
  if (!changed) return;
  persist(saved);
  useComputers.setState({ saved, live });
}
