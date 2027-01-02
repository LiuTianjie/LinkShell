// `@linkshell/host/core`: what a CLI command needs to find, reach, inspect or stop a host, without loading one.
// The package's main entry starts hosts and brings the sessions, drivers and database with it; nothing here may
// import host.ts or anything that does (test/startup-graph.test.ts holds this entry to that).
export { defaultHome, hostPaths, type HostPaths } from "./paths.js";
export { HostAlreadyRunningError, isHostRunning } from "./running.js";
export { instanceLockHeld } from "./instance-lock.js";
export { connectHost, type HostClient } from "./rpc/client.js";
export { localWebSocket, windowsPipe } from "./local-transport.js";
export { withoutClaudeSession } from "./shell-env.js";
export { AccessControl, accessPath, writeAccessPassword } from "./access.js";
export { readKeepAwakeMode, writeKeepAwakeMode } from "./keep-awake.js";
export { shippedApp, runMacMicCommand } from "./input.js";
export { reapOrphans } from "./children.js";
export {
  extractHostHelperOwnerPid,
  inspectProcessInventory,
  normalizeHomePath,
  samePhysicalPath,
  type ClassifiedProcess,
  type LinkShellProcessKind,
  type ProcessInventory,
} from "./process-inventory.js";
