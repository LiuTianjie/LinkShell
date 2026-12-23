// What a service is and where it lives: the shared types, the two services LinkShell installs (host, gateway)
// as data, the context a command resolves from its options, and the path of a unit file.
// It writes no unit file and runs no command.
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { posix, win32 } from "node:path";
import { standaloneBundle } from "../../utils/standalone.js";

export type ServicePlatform = "darwin" | "linux" | "win32";

export const MACOS_SERVICE_LABEL = "com.bd.linkshell.cli-host";
export const LINUX_SERVICE_UNIT = "linkshell-host.service";
export const WINDOWS_TASK_NAME = "LinkShell Host";
export const WINDOWS_WRAPPER_NAME = "host-service.cmd";

export const MACOS_GATEWAY_SERVICE_LABEL = "com.bd.linkshell.cli-gateway";
export const LINUX_GATEWAY_SERVICE_UNIT = "linkshell-gateway.service";

export interface ServiceCommand {
  command: string;
  args: string[];
  ignoreFailure?: boolean;
}

export interface ServiceContextOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  linkshellHome?: string;
  uid?: number;
  user?: string;
  xdgConfigHome?: string;
  nodePath?: string;
  execArgv?: string[];
  entryScript?: string;
  gateway?: string;
}

export interface ServiceContext {
  platform: ServicePlatform;
  homeDir: string;
  linkshellHome: string;
  isCustomLinkshellHome: boolean;
  uid?: number;
  user?: string;
  xdgConfigHome?: string;
  nodePath: string;
  execArgv: string[];
  entryScript: string;
  pathEnv?: string;
  gateway?: string;
  appBundle?: string;
}

export interface InstallServicePlan {
  platform: ServicePlatform;
  serviceName: string;
  filePath: string;
  fileContent: string;
  fileMode: number;
  logPath: string;
  linkshellHome: string;
  commands: ServiceCommand[];
  fallbackCommands?: ServiceCommand[];
}

export interface UninstallServicePlan {
  platform: ServicePlatform;
  serviceName: string;
  filePath: string;
  commands: ServiceCommand[];
  postRemoveCommands?: ServiceCommand[];
  fallbackCommands?: ServiceCommand[];
}

export interface ServiceStatusResult {
  platform: ServicePlatform;
  serviceName: string;
  filePath: string;
  installed: boolean;
  loaded: boolean;
  running: boolean;
  enabled?: boolean;
  pid?: number;
  linger?: boolean;
  state: "running" | "stopped" | "not-installed" | "unknown";
  detail?: string;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type CommandRunner = (command: string, args: string[]) => Promise<CommandResult>;

export interface ServiceFs {
  existsSync(path: string): boolean;
  mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void;
  readFileSync(path: string, encoding: "utf8"): string;
  writeFileSync(path: string, data: string, options?: { mode?: number }): void;
  rmSync(path: string, options?: { force?: boolean }): void;
}

export interface ServiceDeps {
  runner?: CommandRunner;
  fs?: ServiceFs;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  stopExistingHost?: (linkshellHome: string) => Promise<boolean>;
  waitForHostReady?: (linkshellHome: string, timeoutMs: number) => Promise<boolean>;
  waitForGatewayReady?: (host: string | undefined, port: number, timeoutMs: number) => Promise<boolean>;
  checkLinger?: (user: string | undefined) => Promise<boolean | undefined>;
}

/** What differs between the two services as data; planning, running and status are written once against it. */
export interface ServiceSpec {
  /** The word messages use: "LinkShell host service". */
  noun: "host" | "gateway";
  launchdLabel: string;
  systemdUnit: string;
  systemdDescription: string;
  /** The scheduled task and its wrapper script. A service without them is not offered on Windows. */
  windows?: { taskName: string; wrapperName: string };
  /** The log file's name inside the LinkShell home. */
  logName: string;
  /** Whether the unit carries LINKSHELL_GATEWAY: the host's choice of gateway means nothing to a gateway. */
  carriesGatewayEnv: boolean;
  statusCommand: string;
  removeCommand: string;
}

export const HOST_SERVICE: ServiceSpec = {
  noun: "host",
  launchdLabel: MACOS_SERVICE_LABEL,
  systemdUnit: LINUX_SERVICE_UNIT,
  systemdDescription: "LinkShell Host",
  windows: { taskName: WINDOWS_TASK_NAME, wrapperName: WINDOWS_WRAPPER_NAME },
  logName: "host.log",
  carriesGatewayEnv: true,
  statusCommand: "linkshell host service-status",
  removeCommand: "linkshell host uninstall-service",
};

export const GATEWAY_SERVICE: ServiceSpec = {
  noun: "gateway",
  launchdLabel: MACOS_GATEWAY_SERVICE_LABEL,
  systemdUnit: LINUX_GATEWAY_SERVICE_UNIT,
  systemdDescription: "LinkShell Gateway",
  logName: "gateway.log",
  carriesGatewayEnv: false,
  statusCommand: "linkshell gateway status",
  removeCommand: "linkshell gateway uninstall-service",
};

export const DEFAULT_FS: ServiceFs = {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
};

export function platformPath(platform: ServicePlatform) {
  return platform === "win32" ? win32 : posix;
}

export function normalizePathForCompare(platform: ServicePlatform, targetPath: string): string {
  const pathApi = platformPath(platform);
  const resolved = pathApi.resolve(targetPath);
  const root = pathApi.parse(resolved).root;
  const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/, "") : resolved;
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function resolveHomeDir(platform: ServicePlatform, env: NodeJS.ProcessEnv, override?: string): string {
  if (override?.trim()) return override.trim();
  if (platform === "win32") return env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
  return env.HOME?.trim() || homedir();
}

export function resolveUserName(env: NodeJS.ProcessEnv, override?: string): string | undefined {
  if (override?.trim()) return override.trim();
  const fromEnv = env.USER?.trim() || env.LOGNAME?.trim();
  if (fromEnv) return fromEnv;
  try {
    return userInfo().username || undefined;
  } catch {
    return undefined;
  }
}

export function assertSupportedPlatform(platform: NodeJS.Platform = process.platform): ServicePlatform {
  if (platform === "darwin" || platform === "linux" || platform === "win32") return platform;
  throw new Error(
    `Unsupported platform "${platform}" for OS service management. Supported platforms: macOS (darwin), Linux (linux), Windows (win32).`,
  );
}

/** Validates `--gateway` for service installation without persisting side effects during planning. */
export function normalizeGatewayOption(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Invalid --gateway value "". Pass a gateway URL (ws:// or wss://), "off", or "default".');
  }
  const lower = trimmed.toLowerCase();
  if (lower === "default") return undefined;
  if (lower === "off") return "off";
  if (/[\r\n\0"<>|`^!]/.test(trimmed)) {
    throw new Error(`Invalid --gateway value "${raw}".`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid --gateway URL "${raw}". Expected ws://, wss://, http://, https://, "off", or "default".`);
  }
  if (!["ws:", "wss:", "http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error(`Invalid --gateway URL "${raw}". Expected ws://, wss://, http://, or https://.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Gateway URL cannot embed credentials.");
  }
  return parsed.href.replace(/\/+$/, "");
}

export function resolveServiceContext(options: ServiceContextOptions = {}): ServiceContext {
  const platform = assertSupportedPlatform(options.platform ?? process.platform);
  const env = options.env ?? process.env;
  const pathApi = platformPath(platform);
  const homeDir = resolveHomeDir(platform, env, options.homeDir);
  const defaultHome = pathApi.join(homeDir, ".linkshell");
  const explicitHome = (options.linkshellHome ?? env.LINKSHELL_HOME)?.trim() || undefined;
  const linkshellHome = explicitHome ? pathApi.resolve(explicitHome) : defaultHome;
  const isCustomLinkshellHome =
    Boolean(explicitHome) &&
    normalizePathForCompare(platform, linkshellHome) !== normalizePathForCompare(platform, defaultHome);

  let uid: number | undefined;
  if (platform === "darwin") {
    uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
    if (uid === undefined || !Number.isInteger(uid) || uid < 0) {
      throw new Error("Could not determine the current user UID for launchctl.");
    }
  }

  const rawEntry = options.entryScript ?? process.argv[1];
  if (!rawEntry?.trim()) {
    throw new Error("Could not resolve LinkShell CLI entry script path.");
  }
  // Resolve symlinks only for standalone app bundles; package-manager bin symlinks stay valid across upgrades.
  const bundle = !options.entryScript ? standaloneBundle(rawEntry) : undefined;
  const entryScript = bundle ? realpathSync(rawEntry) : pathApi.resolve(rawEntry);
  const execArgv =
    options.execArgv !== undefined
      ? [...options.execArgv]
      : process.execArgv.filter((arg) => !/^--(inspect|debug|prof|cpu-prof|heap-prof)\b/.test(arg));

  return {
    platform,
    homeDir,
    linkshellHome,
    isCustomLinkshellHome,
    uid,
    user: resolveUserName(env, options.user),
    xdgConfigHome: (options.xdgConfigHome ?? env.XDG_CONFIG_HOME)?.trim() || undefined,
    nodePath: options.nodePath ?? process.execPath,
    execArgv,
    entryScript,
    pathEnv: env.PATH?.trim() || undefined,
    gateway: normalizeGatewayOption(options.gateway),
    ...(bundle ? { appBundle: bundle } : {}),
  };
}

function unsupportedOnPlatform(service: ServiceSpec, platform: ServicePlatform): Error {
  const noun = service.noun[0]!.toUpperCase() + service.noun.slice(1);
  return new Error(`${noun} user service is supported on Linux (systemd --user) and macOS (launchd), not "${platform}".`);
}

/** Whether a service can be installed on a platform at all. */
export function isServiceSupported(service: ServiceSpec, platform: ServicePlatform): boolean {
  return platform !== "win32" || service.windows !== undefined;
}

/** The name the platform's service manager knows a service by: launchd label, systemd unit, scheduled task. */
export function unitName(platform: ServicePlatform, service: ServiceSpec): string {
  switch (platform) {
    case "darwin":
      return service.launchdLabel;
    case "linux":
      return service.systemdUnit;
    case "win32":
      if (!service.windows) throw unsupportedOnPlatform(service, platform);
      return service.windows.taskName;
  }
}

/** Where a service's plist, systemd unit or Windows wrapper script is kept. */
export function resolveUnitFilePath(
  ctx: Pick<ServiceContext, "platform" | "homeDir" | "xdgConfigHome"> & Partial<Pick<ServiceContext, "linkshellHome">>,
  service: ServiceSpec,
): string {
  switch (ctx.platform) {
    case "darwin":
      return posix.join(ctx.homeDir, "Library", "LaunchAgents", `${service.launchdLabel}.plist`);
    case "linux": {
      const configBase = ctx.xdgConfigHome || posix.join(ctx.homeDir, ".config");
      return posix.join(configBase, "systemd", "user", service.systemdUnit);
    }
    case "win32":
      if (!service.windows || ctx.linkshellHome === undefined) throw unsupportedOnPlatform(service, ctx.platform);
      return win32.join(ctx.linkshellHome, service.windows.wrapperName);
  }
}

export function serviceNameForPlatform(platform: ServicePlatform): string {
  return unitName(platform, HOST_SERVICE);
}

export function resolveServiceFilePath(
  ctx: Pick<ServiceContext, "platform" | "homeDir" | "linkshellHome" | "xdgConfigHome">,
): string {
  return resolveUnitFilePath(ctx, HOST_SERVICE);
}

export function resolveGatewayServiceFilePath(
  ctx: Pick<ServiceContext, "platform" | "homeDir" | "xdgConfigHome">,
): string {
  return resolveUnitFilePath(ctx, GATEWAY_SERVICE);
}

export function hostForegroundArgs(ctx: Pick<ServiceContext, "execArgv" | "entryScript">): string[] {
  return [...ctx.execArgv, ctx.entryScript, "host", "--_foreground-host"];
}

export function gatewayForegroundArgs(
  ctx: Pick<ServiceContext, "execArgv" | "entryScript">,
  port: number,
  host?: string,
): string[] {
  return [
    ...ctx.execArgv,
    ctx.entryScript,
    "gateway",
    "--_foreground-gw",
    "--port",
    String(port),
    ...(host ? ["--host", host] : []),
  ];
}
