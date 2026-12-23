import { useEffect } from "react";
import { bestLanHost, lanWsUrl, matchLanHost, type LanMatchReason } from "@linkshell/client-core";
import type { PublicIdentity } from "@linkshell/wire";
import { localText } from "./locale-text";

export { lanHostFingerprint, lanHostMachineFallbackFingerprint } from "@linkshell/client-core";
export type { LanMatchReason };

export interface DiscoveredLanHost {
  name: string;
  host: string;
  port: number;
  machineId?: string;
  fingerprint?: string;
  displayName?: string;
}

interface LanMatchableComputer {
  key: string;
  kind: "relay" | "direct";
  url?: string;
  name?: string;
  lanUrl?: string;
  machine?: Pick<PublicIdentity, "id" | "signKey">;
}

/** Builds a normalized `ws://host:port` URL from a discovered LAN host. */
export function lanHostUrl(host: Pick<DiscoveredLanHost, "host" | "port">): string | undefined {
  return lanWsUrl(host.host, host.port);
}

export function lanHostDisplayName(host: Pick<DiscoveredLanHost, "displayName" | "name" | "host">): string {
  return host.displayName?.trim() || host.name?.trim() || host.host.trim() || localText({ zh: "局域网电脑", en: "LAN Computer", ja: "LAN コンピュータ" });
}

function lanHostDedupeKey(host: DiscoveredLanHost): string {
  const mid = host.machineId?.trim();
  if (mid) return `mid:${mid}`;
  const fp = host.fingerprint?.trim().toLowerCase();
  if (fp) return `fp:${fp}`;
  const url = lanHostUrl(host);
  if (url) return `url:${url}`;
  return `name:${host.name.trim()}`;
}

/** Deduplicates and merges discovered mDNS hosts, preserving valid endpoints and richer metadata. */
function mergeDiscoveredLanHosts(
  current: readonly DiscoveredLanHost[],
  incoming: readonly DiscoveredLanHost[],
): DiscoveredLanHost[] {
  const map = new Map<string, DiscoveredLanHost>();
  for (const host of current) {
    if (!lanHostUrl(host)) continue;
    map.set(lanHostDedupeKey(host), host);
  }
  for (const host of incoming) {
    if (!lanHostUrl(host)) continue;
    const key = lanHostDedupeKey(host);
    const prev = map.get(key);
    map.set(key, prev ? {
      ...prev,
      ...host,
      machineId: host.machineId?.trim() || prev.machineId,
      fingerprint: host.fingerprint?.trim() || prev.fingerprint,
      displayName: host.displayName?.trim() || prev.displayName,
    } : host);
  }
  return [...map.values()].sort((a, b) => lanHostDisplayName(a).localeCompare(lanHostDisplayName(b)));
}

/** Replaces the live mDNS snapshot cleanly with valid normalized hosts sorted by name. */
export function normalizeDiscoveredLanHosts(hosts: readonly DiscoveredLanHost[]): DiscoveredLanHost[] {
  return mergeDiscoveredLanHosts([], hosts);
}

/** Checks whether a discovered mDNS host corresponds to a saved/known computer by machineId, fingerprint, or URL. */
export function matchLanHostToComputer(
  host: DiscoveredLanHost,
  computer: LanMatchableComputer,
): LanMatchReason | undefined {
  const url = lanHostUrl(host);
  return matchLanHost(
    { machineId: host.machineId, fingerprint: host.fingerprint, url },
    {
      ids: [computer.machine?.id],
      urls: url
        ? [
            computer.kind === "direct" && computer.url ? lanHostUrlSafeCompare(computer.url) : undefined,
            computer.lanUrl ? lanHostUrlSafeCompare(computer.lanUrl) : undefined,
          ]
        : [],
    },
  );
}

function lanHostUrlSafeCompare(raw: string): string | undefined {
  try {
    const parsed = new URL(raw.includes("://") ? raw : `ws://${raw}`);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return undefined;
    const port = parsed.port || (parsed.protocol === "ws:" ? "7878" : "");
    return `ws://${parsed.hostname.includes(":") ? `[${parsed.hostname}]` : parsed.hostname}${port ? `:${port}` : ""}`;
  } catch {
    return undefined;
  }
}

/** Annotates every computer with its live LAN reachability hint when reachable on the local network. */
export function annotateComputersWithLan<T extends LanMatchableComputer>(
  computers: readonly T[],
  hosts: readonly DiscoveredLanHost[],
): Array<T & { lanReachable?: boolean; lanDiscoveredUrl?: string; lanMatchedBy?: LanMatchReason }> {
  if (hosts.length === 0) return computers as Array<T & { lanReachable?: boolean; lanDiscoveredUrl?: string; lanMatchedBy?: LanMatchReason }>;
  return computers.map((computer) => {
    const hint = bestLanHost(hosts, (host) => matchLanHostToComputer(host, computer), lanHostUrl);
    if (!hint) return computer;
    return {
      ...computer,
      lanReachable: true,
      lanDiscoveredUrl: hint.url,
      lanMatchedBy: hint.matchedBy,
    };
  });
}

/** Finds discovered LAN hosts that do not match any currently listed computer. */
export function findUnmatchedLanHosts(
  computers: readonly LanMatchableComputer[],
  hosts: readonly DiscoveredLanHost[],
): DiscoveredLanHost[] {
  return hosts.filter((host) => !computers.some((computer) => matchLanHostToComputer(host, computer)));
}

export interface LanDiscoveryBridge {
  hasDiscovery(): boolean;
  start(): Promise<boolean>;
  stop(): Promise<void>;
  getHosts(): Promise<DiscoveredLanHost[]>;
  subscribe(listener: (event: { hosts: DiscoveredLanHost[] }) => void): () => void;
}

const noopBridge: LanDiscoveryBridge = {
  hasDiscovery: () => false,
  start: () => Promise.resolve(false),
  stop: () => Promise.resolve(),
  getHosts: () => Promise.resolve([]),
  subscribe: () => () => {},
};

let activeBridge: LanDiscoveryBridge = noopBridge;

/** Binds the native `link-layout` mDNS bridge from UI/runtime layers without pulling Expo into pure store modules. */
export function bindLanDiscoveryBridge(bridge: LanDiscoveryBridge): void {
  activeBridge = bridge;
}

/** Refcounted native mDNS discovery manager, extracted for deterministic lifecycle unit tests. */
export function createLanDiscoveryController(
  bridge: LanDiscoveryBridge,
  onHosts: (hosts: DiscoveredLanHost[]) => void,
) {
  let refs = 0;
  let unsubscribe: (() => void) | null = null;
  let sawEvent = false;
  let generation = 0;

  const startLocked = () => {
    if (!bridge.hasDiscovery()) return;
    generation += 1;
    const token = generation;
    sawEvent = false;
    unsubscribe?.();
    unsubscribe = bridge.subscribe((event) => {
      if (token !== generation || refs === 0) return;
      sawEvent = true;
      onHosts(normalizeDiscoveredLanHosts(event.hosts ?? []));
    });
    void bridge.start().catch(() => false);
    void bridge
      .getHosts()
      .then((hosts) => {
        if (token !== generation || refs === 0 || sawEvent) return;
        onHosts(normalizeDiscoveredLanHosts(hosts ?? []));
      })
      .catch(() => {});
  };

  const stopLocked = () => {
    generation += 1;
    unsubscribe?.();
    unsubscribe = null;
    void bridge.stop().catch(() => {});
  };

  return {
    acquire(): () => void {
      refs += 1;
      if (refs === 1) startLocked();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        refs = Math.max(0, refs - 1);
        if (refs === 0) stopLocked();
      };
    },
    async refresh(): Promise<DiscoveredLanHost[]> {
      if (!bridge.hasDiscovery()) return [];
      const hosts = normalizeDiscoveredLanHosts(await bridge.getHosts().catch(() => []));
      onHosts(hosts);
      return hosts;
    },
    activeCount: () => refs,
  };
}

let hostsSink: (hosts: DiscoveredLanHost[]) => void = () => {};

/** Registers the store setter used by the global native LAN discovery controller. */
export function bindLanHostsSink(sink: (hosts: DiscoveredLanHost[]) => void): void {
  hostsSink = sink;
}

const sharedController = createLanDiscoveryController(
  {
    hasDiscovery: () => activeBridge.hasDiscovery(),
    start: () => activeBridge.start(),
    stop: () => activeBridge.stop(),
    getHosts: () => activeBridge.getHosts(),
    subscribe: (listener) => activeBridge.subscribe(listener),
  },
  (hosts) => {
    hostsSink(hosts);
  },
);

export function isLanDiscoveryAvailable(): boolean {
  return activeBridge.hasDiscovery();
}

function acquireLanDiscovery(): () => void {
  return sharedController.acquire();
}

/** Keeps native LAN mDNS discovery active while `enabled` is true. */
export function useLanDiscovery(enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    return acquireLanDiscovery();
  }, [enabled]);
}
