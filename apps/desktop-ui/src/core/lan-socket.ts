import {
  HybridLanGatewaySocket as CoreHybridLanGatewaySocket,
  bestLanHost,
  lanWsUrl,
  matchLanHost,
  type HybridExhaustion,
  type HybridLanGatewaySocketOptions,
  type LanMatchReason,
} from "@linkshell/client-core";
import type { LanHostEntry } from "../bridge/desktop-bridge";
import type { Computer } from "./connections";

export { lanHostFingerprint } from "@linkshell/client-core";

export const DEFAULT_HAPPY_EYEBALLS_DELAY_MS = 60;

function isIpv4(address: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(address);
}

function isLinkLocalIpv6(address: string): boolean {
  return /^fe80:/i.test(address);
}

/** Picks the most reliable LAN dial address (IPv4 first, then non-link-local IPv6, then hostname). */
function preferredLanAddress(entry: Pick<LanHostEntry, "addresses" | "host">): string | undefined {
  const candidates = (entry.addresses ?? [])
    .map((addr) => addr.trim())
    .filter((addr) => addr.length > 0 && addr !== "127.0.0.1" && addr !== "::1");
  const ipv4 = candidates.find(isIpv4);
  if (ipv4) return ipv4;
  const nonLinkLocalIpv6 = candidates.find((addr) => !isLinkLocalIpv6(addr));
  if (nonLinkLocalIpv6) return nonLinkLocalIpv6;
  return candidates[0] ?? entry.host;
}

/** Normalizes a discovered mDNS `LanHostEntry` into a `ws://host:port` gateway URL. */
export function lanHostEntryUrl(entry: Pick<LanHostEntry, "addresses" | "host" | "hostPort" | "port" | "srvPort">): string | undefined {
  return lanWsUrl(preferredLanAddress(entry), entry.hostPort ?? (entry.port > 0 ? entry.port : entry.srvPort));
}

function normalizeWsOrigin(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return undefined;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return undefined;
  }
}

export function matchLanHostEntry(
  entry: LanHostEntry,
  computer: Pick<Computer, "gateway" | "machine" | "relayId" | "lanUrl">,
): LanMatchReason | undefined {
  const url = lanHostEntryUrl(entry);
  return matchLanHost(
    { machineId: entry.machineId, fingerprint: entry.fingerprint, url },
    {
      ids: [computer.machine.id, computer.relayId],
      urls: url ? [normalizeWsOrigin(computer.gateway), computer.lanUrl ? normalizeWsOrigin(computer.lanUrl) : undefined] : [],
    },
  );
}

export function resolveLanEndpointForComputer(
  computer: Pick<Computer, "gateway" | "machine" | "relayId" | "lanUrl">,
  hosts: readonly LanHostEntry[],
): { url: string; matchedBy: LanMatchReason; host: LanHostEntry } | undefined {
  return bestLanHost(hosts, (host) => matchLanHostEntry(host, computer), lanHostEntryUrl);
}

/** When neither path opened the desktop reports whichever error came last, and closes with what ended the last path. */
function reportExhausted({ step, lanCloseReason, lastError }: HybridExhaustion): { error?: unknown; reason: string } {
  return { error: lastError, reason: lanCloseReason ?? step };
}

/** The desktop's LAN + gateway race: the gateway starts 60 ms after the LAN unless told otherwise. */
export class HybridLanGatewaySocket extends CoreHybridLanGatewaySocket {
  constructor(
    options: Omit<HybridLanGatewaySocketOptions, "happyEyeballsDelayMs" | "reportExhausted"> & {
      happyEyeballsDelayMs?: number;
    },
  ) {
    super({
      ...options,
      happyEyeballsDelayMs: options.happyEyeballsDelayMs ?? DEFAULT_HAPPY_EYEBALLS_DELAY_MS,
      reportExhausted,
    });
  }
}
