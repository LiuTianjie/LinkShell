import {
  HOST_PROTOCOL,
  RpcError,
  type HostFeatureCapabilities,
  type MachineInfo,
} from "@linkshell/wire";

export type HostFeature =
  | keyof HostFeatureCapabilities
  | "machineRename"
  | "mcpApps"
  | "directChannel";

/** Minimum `HOST_PROTOCOL` revision that introduced each structured capability on hosts predating `machine.capabilities`. */
export const MIN_HOST_PROTOCOL: Record<keyof HostFeatureCapabilities, number> = {
  sideChat: 1,
  sessionTerminals: 2,
  machineMetrics: 3,
  keepAwake: 4,
  gitDiff: 4,
  projectFiles: 4,
  clipboard: 4,
  screenPrivacy: 4,
  fileManage: 4,
  pushToStart: 4,
  durableQueue: 5,
  worktreeTriState: 5,
  screenStructuredErrors: 5,
  // Added post-v5: only hosts explicitly advertising `capabilities.externalLockObservation: true` have it.
  externalLockObservation: Number.POSITIVE_INFINITY,
  // Added post-v5: only hosts explicitly advertising `capabilities.contentSearch: true` have it.
  contentSearch: Number.POSITIVE_INFINITY,
  // Added post-v5: only hosts explicitly advertising `capabilities.live: true` have it.
  live: Number.POSITIVE_INFINITY,
  // Added post-v5: only hosts explicitly advertising `capabilities.remoteUpgrade: true` have it.
  remoteUpgrade: Number.POSITIVE_INFINITY,
  // Added post-v5: hosts supporting zero-network `machine.upgrade` `status` polling, live progress phases, and push notifications.
  remoteUpgradeProgress: Number.POSITIVE_INFINITY,
  // Added post-v5: hosts supporting OS lock screen detection & biometric-backed desktop unlock (`screen.lockState`, `screen.unlockDesktop`).
  screenUnlock: Number.POSITIVE_INFINITY,
};

/**
 * Single cross-surface capability gate for both Mobile and Desktop/Web shells.
 * Prefers explicit `machine.capabilities[feature]` when advertised by v5+ hosts,
 * falling back cleanly to `machine.protocol` revision for older hosts.
 */
export function hasHostFeature(
  machine: MachineInfo | undefined,
  feature: HostFeature,
): boolean {
  if (!machine || machine.locked) return false;
  if (feature === "machineRename") return Boolean(machine.naming);
  if (feature === "directChannel") return Boolean(machine.direct);
  if (feature === "mcpApps") {
    return machine.agents.some(
      (agent) => agent.capabilities.mcpApps ?? agent.id === "codex",
    );
  }
  const advertised = machine.capabilities?.[feature];
  if (typeof advertised === "boolean") return advertised;
  const protocol = machine.protocol ?? 0;
  return protocol >= MIN_HOST_PROTOCOL[feature];
}

/**
 * True when an unlocked host reports a protocol revision older than `minProtocol`
 * (defaults to the current `HOST_PROTOCOL`).
 */
export function isHostOutdated(
  machine: MachineInfo | undefined,
  minProtocol = HOST_PROTOCOL,
): boolean {
  if (!machine || machine.locked) return false;
  return (machine.protocol ?? 0) < minProtocol;
}

/** Throws a typed `host_outdated` `RpcError` when the connected host lacks `feature`. */
export function requireHostFeature(
  machine: MachineInfo | undefined,
  feature: HostFeature,
): void {
  if (!hasHostFeature(machine, feature)) {
    throw RpcError.app(
      "host_outdated",
      "电脑上的 LinkShell 版本较旧，暂不支持此功能，请更新电脑上的 LinkShell",
      { feature, protocol: machine?.protocol ?? 0 },
    );
  }
}
