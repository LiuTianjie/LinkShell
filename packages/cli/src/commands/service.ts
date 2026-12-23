// OS service management for the host and the gateway (launchd, systemd --user, Windows scheduled task).
// This file is only the door: what the rest of the CLI imports. The code is in service/.
export {
  LINUX_GATEWAY_SERVICE_UNIT,
  LINUX_SERVICE_UNIT,
  MACOS_GATEWAY_SERVICE_LABEL,
  MACOS_SERVICE_LABEL,
  WINDOWS_TASK_NAME,
  WINDOWS_WRAPPER_NAME,
  assertSupportedPlatform,
  normalizeGatewayOption,
  resolveGatewayServiceFilePath,
  resolveServiceContext,
  resolveServiceFilePath,
  serviceNameForPlatform,
  type CommandResult,
  type CommandRunner,
  type InstallServicePlan,
  type ServiceCommand,
  type ServiceContext,
  type ServiceContextOptions,
  type ServiceDeps,
  type ServiceFs,
  type ServicePlatform,
  type ServiceStatusResult,
  type UninstallServicePlan,
} from "./service/context.js";
export {
  buildLaunchdPlist,
  buildSystemdUnit,
  buildWindowsWrapperCmd,
  extractGatewayFromServiceFile,
  extractHomeFromServiceFile,
} from "./service/units.js";
export {
  formatCommand,
  formatInstallDryRun,
  formatUninstallDryRun,
  planInstallGatewayService,
  planInstallService,
  planUninstallGatewayService,
  planUninstallService,
} from "./service/plan.js";
export { formatCommandFailure } from "./service/exec.js";
export {
  runInstallGatewayService,
  runInstallService,
  runUninstallGatewayService,
  runUninstallService,
  stopHostByPidFile,
} from "./service/run.js";
export {
  checkLinuxLinger,
  formatServiceStatus,
  getGatewayServiceStatus,
  getHomeServiceStatus,
  getServiceStatus,
  isSystemdUserAvailable,
  parseLinuxServiceStatus,
  parseLinuxSystemdShowStatus,
  parseMacServiceStatus,
  parseSystemdShowProperties,
  parseWindowsServiceStatus,
  runServiceStatus,
  unitMatchesHome,
} from "./service/status.js";
export {
  restartManagedHostService,
  startManagedHostService,
  stopManagedGatewayService,
  stopManagedHostService,
  syncManagedHostServiceUnit,
} from "./service/managed.js";
