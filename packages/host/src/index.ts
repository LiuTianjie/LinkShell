export { instanceLockHeld } from "./instance-lock.js";
export { defaultHome, startHost, hostPaths, isHostRunning, HostAlreadyRunningError, type HostOptions, type HostPaths, type RunningHost } from "./host.js";
export { connectHost, type HostClient } from "./rpc/client.js";
export { localWebSocket, windowsPipe } from "./local-transport.js";
export { SessionHub, type Subscriber } from "./hub.js";
export { HostStore } from "./store.js";
export { CodexDriver } from "./drivers/codex/driver.js";
export type { AgentDriver, DiscoveredSession, DriverHost, DriverStatus, HistoryItem, LaunchSpec } from "./drivers/types.js";
export type { DriverBehavior } from "./drivers/behavior.js";
export { resolveLoginShellEnv, withoutClaudeSession } from "./shell-env.js";
export { AcpDriver, type AcpAgentSpec } from "./drivers/acp/driver.js";
export { ClaudeDriver } from "./drivers/claude/driver.js";
export { ACP_AGENTS, defaultDrivers } from "./drivers/registry.js";

export { shippedApp, resolveShippedApp, resetShippedAppCache, runMacMicCommand } from "./input.js";
export { AccessControl, accessPath, writeAccessPassword } from "./access.js";
export { KeepAwakeManager, readKeepAwakeMode, writeKeepAwakeMode } from "./keep-awake.js";
export { gitDiff, gitRevertFile } from "./git-diff.js";
export { listProjectFiles, scoreProjectPath } from "./fs.js";
export { MdnsAdvertiser, buildMdnsCommand, hostFingerprint } from "./mdns.js";
export { readClipboard, writeClipboard } from "./clipboard.js";

export { reapOrphans } from "./children.js";
export {
  buildAncestorSet,
  classifyProcesses,
  extractBundlePath,
  extractEnvHomeFromText,
  extractHomeArg,
  extractHostHelperOwnerPid,
  extractMenubarOwnerPid,
  extractParentPidArg,
  findStaleArtifacts,
  inspectProcessInventory,
  isProtectedWindowsScreenService,
  normalizeHomePath,
  parseUnixPsOutput,
  samePhysicalPath,
  parseWindowsCimOutput,
  type ClassifiedProcess,
  type ClassifyOptions,
  type InventoryOptions,
  type LinkShellProcessKind,
  type PhysicalPathFs,
  type ProcessInventory,
  type RawProcessEntry,
} from "./process-inventory.js";
