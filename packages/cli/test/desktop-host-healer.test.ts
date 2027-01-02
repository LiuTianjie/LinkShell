import { describe, expect, it, vi } from "vitest";
import { HostSelfHealer, type HostSelfHealerDeps, type SelfHealKind } from "../src/commands/desktop-host-healer.js";

function makeHealer(overrides: Partial<HostSelfHealerDeps> = {}) {
  const logs: string[] = [];
  const recoveredKinds: SelfHealKind[] = [];
  let fullDbChecks = 0;
  let onRecoveredCalls = 0;
  let nowValue = 1_000_000;
  const deps: HostSelfHealerDeps = {
    isConnected: () => false,
    isHostStarting: () => false,
    hasUpdateOrTakeoverInProgress: () => false,
    isHostAlive: () => false,
    probeHostLive: async () => false,
    requestFullDbCheck: () => { fullDbChecks += 1; },
    recoverHost: async (kind) => { recoveredKinds.push(kind); },
    onRecovered: () => { onRecoveredCalls += 1; },
    log: (msg) => { logs.push(msg); },
    now: () => nowValue,
    graceMs: 10,
    wedgedGraceMs: 10,
    cooldownsMs: [0, 10, 10],
    windowMs: 60_000,
    maxAttemptsInWindow: 3,
    healthyResetMs: 30_000,
    ...overrides,
  };
  return {
    healer: new HostSelfHealer(deps),
    logs,
    recoveredKinds,
    get fullDbChecks() { return fullDbChecks; },
    get onRecoveredCalls() { return onRecoveredCalls; },
    advanceNow(ms: number) { nowValue += ms; },
  };
}

const flush = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

describe("HostSelfHealer", () => {
  it("automatically recovers a dead host after unexpected disconnect and escalates repeated crashes to full DB integrity check", async () => {
    const ctx = makeHealer();
    ctx.healer.onHostOnline();
    ctx.healer.onUnexpectedDisconnect("socket-close");
    await flush();

    expect(ctx.recoveredKinds).toEqual(["dead"]);
    expect(ctx.fullDbChecks).toBe(0);
    expect(ctx.onRecoveredCalls).toBe(1);

    // Second failure within window escalates to full SQLite integrity_check.
    ctx.advanceNow(5_000);
    ctx.healer.onHostOnline();
    ctx.healer.onUnexpectedDisconnect("socket-close");
    await flush();

    expect(ctx.recoveredKinds).toEqual(["dead", "dead"]);
    expect(ctx.fullDbChecks).toBe(1);
    expect(ctx.onRecoveredCalls).toBe(2);
    ctx.healer.stop();
  });

  it("double-checks live RPC before restarting an alive PID and recovers genuinely wedged hosts", async () => {
    const probeHostLive = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const ctx = makeHealer({
      isHostAlive: () => true,
      probeHostLive,
    });

    // First blip: Host answers probe -> no restart!
    ctx.healer.onHostOnline();
    ctx.healer.onUnexpectedDisconnect("heartbeat-timeout");
    await flush();
    expect(probeHostLive).toHaveBeenCalledTimes(1);
    expect(ctx.recoveredKinds).toEqual([]);
    expect(ctx.onRecoveredCalls).toBe(1);

    // Second failure: Host is alive but does not answer probe -> wedged recovery!
    ctx.healer.onHostOnline();
    ctx.healer.onUnexpectedDisconnect("heartbeat-timeout");
    await flush();
    expect(probeHostLive).toHaveBeenCalledTimes(2);
    expect(ctx.recoveredKinds).toEqual(["wedged"]);
    ctx.healer.stop();
  });

  it("never auto-heals after an intentional stop, and slows down past the 3-per-window budget", async () => {
    const ctx = makeHealer();

    // Intentional stop suppresses auto-heal.
    ctx.healer.onHostOnline();
    ctx.healer.beginAction("stop");
    ctx.healer.onUnexpectedDisconnect("socket-close");
    ctx.healer.endAction("stop");
    await flush();
    expect(ctx.recoveredKinds).toEqual([]);

    // Re-enable via start, then hit 3 failures -> the 4th waits for the slow retry.
    ctx.healer.beginAction("start");
    ctx.healer.endAction("start");
    for (let i = 0; i < 4; i++) {
      ctx.advanceNow(1_000);
      ctx.healer.onHostOnline();
      ctx.healer.onUnexpectedDisconnect("socket-close");
      await flush();
    }
    expect(ctx.recoveredKinds).toEqual(["dead", "dead", "dead"]);
    expect(ctx.logs.some((line) => line.includes("retrying once a minute"))).toBe(true);

    // Staying healthy longer than healthyResetMs clears the circuit breaker.
    ctx.healer.onHostOnline();
    ctx.advanceNow(40_000);
    ctx.healer.onUnexpectedDisconnect("socket-close");
    await flush();
    expect(ctx.recoveredKinds).toEqual(["dead", "dead", "dead", "dead"]);
    ctx.healer.stop();
  });

  it("keeps trying once the budget is spent, so a dead host is never left dead", async () => {
    const ctx = makeHealer({ circuitRetryMs: 30 });
    for (let i = 0; i < 3; i++) {
      ctx.healer.onHostOnline();
      ctx.healer.onUnexpectedDisconnect("socket-close");
      await flush();
    }
    expect(ctx.recoveredKinds).toHaveLength(3);
    ctx.healer.onUnexpectedDisconnect("socket-close");
    await flush(120);
    expect(ctx.recoveredKinds).toHaveLength(4);
    ctx.healer.stop();
  });
});
