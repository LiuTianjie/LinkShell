import { describe, expect, it } from "vitest";
import { HOST_PROTOCOL, RpcError, type MachineInfo } from "@linkshell/wire";
import {
  MIN_HOST_PROTOCOL,
  hasHostFeature,
  isHostOutdated,
  requireHostFeature,
} from "../src/index.js";

function makeMachine(overrides: Partial<MachineInfo> = {}): MachineInfo {
  return {
    machineId: "m-1",
    hostname: "macbook",
    platform: "darwin",
    hostVersion: "0.10.135",
    protocol: HOST_PROTOCOL,
    agents: [
      {
        id: "codex",
        label: "Codex",
        tier: "multi_client",
        installed: true,
        capabilities: {
          interrupt: true,
          steer: true,
          permissions: true,
          images: true,
          fork: true,
          models: true,
          modes: true,
          audio: false,
          embeddedContext: true,
          mcpApps: true,
        },
      },
    ],
    ...overrides,
  };
}

describe("host capabilities gate", () => {
  it("returns false for missing or locked machines", () => {
    expect(hasHostFeature(undefined, "gitDiff")).toBe(false);
    expect(hasHostFeature(makeMachine({ locked: true }), "gitDiff")).toBe(false);
    expect(isHostOutdated(undefined)).toBe(false);
    expect(isHostOutdated(makeMachine({ locked: true, protocol: 1 }))).toBe(false);
  });

  it("prefers explicit v5 capabilities over protocol revision", () => {
    const machine = makeMachine({
      protocol: 5,
      capabilities: {
        durableQueue: true,
        worktreeTriState: false,
        gitDiff: false,
      },
    });
    expect(hasHostFeature(machine, "durableQueue")).toBe(true);
    expect(hasHostFeature(machine, "worktreeTriState")).toBe(false);
    expect(hasHostFeature(machine, "gitDiff")).toBe(false);
    // Unspecified keys fall back to protocol revision, except post-v5 explicit-only flags.
    expect(hasHostFeature(machine, "screenStructuredErrors")).toBe(true);
    expect(hasHostFeature(machine, "externalLockObservation")).toBe(false);
    expect(
      hasHostFeature(
        makeMachine({ protocol: 5, capabilities: { externalLockObservation: true } }),
        "externalLockObservation",
      ),
    ).toBe(true);
  });

  it("falls back cleanly to MIN_HOST_PROTOCOL on legacy hosts without capabilities", () => {
    const proto3 = makeMachine({ protocol: 3, capabilities: undefined });
    expect(hasHostFeature(proto3, "sideChat")).toBe(true);
    expect(hasHostFeature(proto3, "machineMetrics")).toBe(true);
    expect(hasHostFeature(proto3, "gitDiff")).toBe(false);
    expect(hasHostFeature(proto3, "durableQueue")).toBe(false);
    expect(isHostOutdated(proto3)).toBe(true);
    expect(isHostOutdated(proto3, 3)).toBe(false);

    const proto4 = makeMachine({ protocol: 4, capabilities: undefined });
    expect(hasHostFeature(proto4, "gitDiff")).toBe(true);
    expect(hasHostFeature(proto4, "fileManage")).toBe(true);
    expect(hasHostFeature(proto4, "durableQueue")).toBe(false);
    expect(MIN_HOST_PROTOCOL.durableQueue).toBe(5);
  });

  it("evaluates non-protocol features (machineRename, directChannel, mcpApps)", () => {
    const base = makeMachine({
      naming: { defaultName: "macbook", configured: false },
      direct: { iceServers: ["stun:stun.l.google.com:19302"] },
    });
    expect(hasHostFeature(base, "machineRename")).toBe(true);
    expect(hasHostFeature(base, "directChannel")).toBe(true);
    expect(hasHostFeature(base, "mcpApps")).toBe(true);

    const claudeOnly = makeMachine({
      naming: undefined,
      direct: undefined,
      agents: [
        {
          id: "claude",
          label: "Claude Code",
          tier: "handoff",
          installed: true,
          capabilities: {
            interrupt: true,
            steer: false,
            permissions: true,
            images: true,
            fork: true,
            models: true,
            modes: true,
            audio: false,
            embeddedContext: true,
          },
        },
      ],
    });
    expect(hasHostFeature(claudeOnly, "machineRename")).toBe(false);
    expect(hasHostFeature(claudeOnly, "directChannel")).toBe(false);
    expect(hasHostFeature(claudeOnly, "mcpApps")).toBe(false);
  });

  it("throws typed host_outdated RpcError from requireHostFeature", () => {
    const oldMachine = makeMachine({ protocol: 2 });
    let caught: unknown;
    try {
      requireHostFeature(oldMachine, "durableQueue");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RpcError);
    expect((caught as RpcError).appCode).toBe("host_outdated");
    expect(() => requireHostFeature(makeMachine(), "durableQueue")).not.toThrow();
  });
});
