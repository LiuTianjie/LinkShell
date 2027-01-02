import { describe, expect, it } from "vitest";
import type { Computer } from "@/lib/computers";
import {
  resolveFallbackComputerState,
  resolveRetainedConnections,
  resolveRetainedPendingKeys,
} from "@/lib/retained-computers";

function relayComputer(id: string, options: { online: boolean; locked?: boolean }): Computer {
  return {
    key: `wss://gw.example#${id}`,
    kind: "relay",
    gateway: "wss://gw.example",
    machine: {
      id,
      name: id,
      signKey: `sign-${id}`,
      boxKey: `box-${id}`,
      online: options.online,
      via: "account",
      ...(options.locked ? { locked: true } : {}),
    },
  };
}

describe("retained computers synchronous hydration", () => {
  it("hydrates warm pooled and active connections on the first render after returning from a session", () => {
    const macA = relayComputer("mac-a", { online: true, locked: true });
    const macB = relayComputer("mac-b", { online: true, locked: true });
    const connA = { key: macA.key };
    const connB = { key: macB.key };

    // On frame 1 after focused flips false -> true, stateConnections is still empty ({}),
    // but both connections already live in the shared pool / activeConnection.
    const resolved = resolveRetainedConnections({
      enabled: true,
      appForeground: true,
      computers: [macA, macB],
      stateConnections: {},
      activeConnection: connA,
      noComputerKey: "none",
      getPooled: (key) => (key === macB.key ? connB : undefined),
    });

    expect(resolved[macA.key]).toBe(connA);
    expect(resolved[macB.key]).toBe(connB);
  });

  it("keeps stateConnections referentially stable when already hydrated", () => {
    const macA = relayComputer("mac-a", { online: true });
    const connA = { key: macA.key };
    const stateConnections = { [macA.key]: connA };

    const resolved = resolveRetainedConnections({
      enabled: true,
      appForeground: true,
      computers: [macA],
      stateConnections,
      activeConnection: connA,
      noComputerKey: "none",
      getPooled: () => connA,
    });

    expect(resolved).toBe(stateConnections);
  });

  it("marks connectable non-active computers as pending on foreground resume instead of flashing locked", () => {
    const activeMac = relayComputer("mac-active", { online: true, locked: true });
    const bgMac = relayComputer("mac-bg", { online: true, locked: true });
    const offlineLockedMac = relayComputer("mac-offline", { online: false, locked: true });
    const activeConn = { key: activeMac.key };

    const resolved = resolveRetainedConnections({
      enabled: true,
      appForeground: true,
      computers: [activeMac, bgMac, offlineLockedMac],
      stateConnections: {},
      activeConnection: activeConn,
      noComputerKey: "none",
      getPooled: () => undefined,
    });

    const pending = resolveRetainedPendingKeys({
      enabled: true,
      appForeground: true,
      computers: [activeMac, bgMac, offlineLockedMac],
      resolvedConnections: resolved,
      isConnectable: (c) => c.kind === "relay" && c.machine.online,
    });

    expect(resolved[activeMac.key]).toBe(activeConn);
    expect(pending.has(activeMac.key)).toBe(false);
    // Connectable background computer is pending acquisition -> connecting, NOT locked banner flash.
    expect(pending.has(bgMac.key)).toBe(true);
    expect(resolveFallbackComputerState(bgMac, pending.has(bgMac.key))).toEqual({
      connecting: true,
      locked: false,
    });
    // Truly offline password-protected computer remains locked and never exposes cached sessions.
    expect(pending.has(offlineLockedMac.key)).toBe(false);
    expect(resolveFallbackComputerState(offlineLockedMac, pending.has(offlineLockedMac.key))).toEqual({
      connecting: false,
      locked: true,
    });
  });
});
