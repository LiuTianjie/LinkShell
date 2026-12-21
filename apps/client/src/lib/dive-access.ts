import { useCallback, useEffect, useState } from "react";
import type { ProMembership } from "@linkshell/client-core";
import { useAccount } from "./account";
import { loadAccountMembership } from "./account-membership";
import { useConnection } from "./client";

export type DiveAccessStatus = "allowed" | "loading" | "sign_in_required" | "pro_required";

export interface DiveAccessState {
  status: DiveAccessStatus;
  membership?: ProMembership;
  refresh(): Promise<void>;
}

const CACHE_TTL_MS = 60_000;
const membershipCache = new Map<string, { membership: ProMembership; fetchedAt: number }>();

function isOfficialGatewayUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url.replace(/^ws/i, "http")).hostname.toLowerCase();
    return host === "gateway.itool.tech" || host.endsWith(".itool.tech");
  } catch {
    return false;
  }
}

/**
 * Evaluates LinkShell Dive membership entitlement (Pro unlocks Dive; users supply their own
 * Gemini API key stored locally on their Mac). Keeps local/self-hosted development gateways
 * unblocked while strictly gating free iTool accounts and official gateway sessions.
 */
export function useDiveAccess(): DiveAccessState {
  const session = useAccount((s) => s.session);
  const { computer } = useConnection();
  const officialGateway = computer.kind === "relay" && isOfficialGatewayUrl(computer.gateway);
  const userId = session?.userId;

  const [membership, setMembership] = useState<ProMembership | undefined>(() => {
    if (!userId) return undefined;
    const hit = membershipCache.get(userId);
    return hit && Date.now() - hit.fetchedAt < CACHE_TTL_MS ? hit.membership : undefined;
  });
  const [loading, setLoading] = useState(Boolean(userId && !membership));

  const refresh = useCallback(async () => {
    if (!userId) {
      setMembership(undefined);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const next = await loadAccountMembership(userId);
      membershipCache.set(userId, { membership: next, fetchedAt: Date.now() });
      setMembership(next);
    } catch {
      // Keep last known membership state on transient network failure.
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    if (!userId) {
      setMembership(undefined);
      setLoading(false);
      return;
    }
    const cached = membershipCache.get(userId);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      setMembership(cached.membership);
      setLoading(false);
      return;
    }
    void refresh();
  }, [userId, refresh]);

  let status: DiveAccessStatus = "allowed";
  if (userId) {
    if (membership?.plan === "pro") status = "allowed";
    else if (membership?.plan === "free") status = "pro_required";
    else if (loading) status = officialGateway ? "loading" : "allowed";
    else status = officialGateway ? "pro_required" : "allowed";
  } else if (officialGateway) {
    status = "sign_in_required";
  }

  return { status, membership, refresh };
}
