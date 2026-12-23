// What state a service is in: asking the platform's service manager, reading its answer (launchctl, systemctl,
// schtasks, loginctl) and printing it. It changes nothing: starting and stopping are in managed.ts.
import { stdoutStyle } from "../../utils/format.js";
import {
  DEFAULT_FS,
  GATEWAY_SERVICE,
  HOST_SERVICE,
  LINUX_SERVICE_UNIT,
  MACOS_SERVICE_LABEL,
  WINDOWS_TASK_NAME,
  isServiceSupported,
  normalizePathForCompare,
  resolveServiceContext,
  resolveUnitFilePath,
  resolveUserName,
  unitName,
  type CommandResult,
  type CommandRunner,
  type ServiceContext,
  type ServiceContextOptions,
  type ServiceDeps,
  type ServiceFs,
  type ServicePlatform,
  type ServiceSpec,
  type ServiceStatusResult,
} from "./context.js";
import { defaultRunner, isLegacyLaunchctlUnsupported } from "./exec.js";
import { extractHomeFromServiceFile } from "./units.js";

/** Checks whether `systemd --user` is reachable in the current Linux session. */
export async function isSystemdUserAvailable(runner: CommandRunner = defaultRunner): Promise<boolean> {
  if (process.platform !== "linux" && runner === defaultRunner) return false;
  const res = await runner("systemctl", ["--user", "show-environment"]);
  return res.exitCode === 0;
}

/**
 * Checks whether systemd user lingering is enabled so user services survive SSH logout and start at boot.
 * Returns `true`, `false`, or `undefined` if it cannot be determined.
 */
export async function checkLinuxLinger(
  options: { user?: string; runner?: CommandRunner; fs?: Pick<ServiceFs, "existsSync"> } = {},
): Promise<boolean | undefined> {
  const user = resolveUserName(process.env, options.user);
  const runner = options.runner ?? defaultRunner;
  const fsImpl = options.fs ?? DEFAULT_FS;
  if (user) {
    const res = await runner("loginctl", ["show-user", user, "-p", "Linger", "--value"]);
    if (res.exitCode === 0) {
      const value = res.stdout.trim().toLowerCase();
      if (value === "yes") return true;
      if (value === "no") return false;
    }
    try {
      if (fsImpl.existsSync(`/var/lib/systemd/linger/${user}`)) return true;
      if (fsImpl.existsSync("/var/lib/systemd/linger")) return false;
    } catch {}
  }
  return undefined;
}

export function parseMacServiceStatus(
  installed: boolean,
  result: CommandResult,
  filePath: string,
  isLegacyList = false,
  serviceName = MACOS_SERVICE_LABEL,
): ServiceStatusResult {
  const combined = `${result.stdout}\n${result.stderr}`;
  if (result.exitCode === 0) {
    if (isLegacyList) {
      const pidMatch = /"PID"\s*=\s*(\d+)\s*;/.exec(result.stdout);
      const pid = pidMatch?.[1] ? Number(pidMatch[1]) : undefined;
      const running = pid !== undefined;
      return {
        platform: "darwin",
        serviceName,
        filePath,
        installed,
        loaded: true,
        running,
        enabled: true,
        ...(pid !== undefined ? { pid } : {}),
        state: running ? "running" : "stopped",
      };
    }

    const stateMatch = /^\s*state\s*=\s*(.+)$/im.exec(result.stdout);
    const stateLabel = stateMatch?.[1]?.trim().toLowerCase();
    const pidMatch = /^\s*pid\s*=\s*(\d+)$/im.exec(result.stdout);
    const pid = pidMatch?.[1] ? Number(pidMatch[1]) : undefined;
    const running = stateLabel === "running" || (pid !== undefined && stateLabel !== "not running");
    const lastExitMatch = /^\s*last exit code\s*=\s*(.+)$/im.exec(result.stdout);
    const detail = !running && stateLabel ? `${stateLabel}${lastExitMatch?.[1] ? ` (last exit: ${lastExitMatch[1].trim()})` : ""}` : undefined;

    return {
      platform: "darwin",
      serviceName,
      filePath,
      installed,
      loaded: true,
      running,
      enabled: true,
      ...(pid !== undefined ? { pid } : {}),
      state: running ? "running" : "stopped",
      ...(detail ? { detail } : {}),
    };
  }

  if (/could not find service|service not found/i.test(combined) || result.exitCode === 113) {
    return {
      platform: "darwin",
      serviceName,
      filePath,
      installed,
      loaded: false,
      running: false,
      state: installed ? "stopped" : "not-installed",
      ...(installed ? { detail: "plist exists, service not currently loaded" } : {}),
    };
  }

  return {
    platform: "darwin",
    serviceName,
    filePath,
    installed,
    loaded: false,
    running: false,
    state: installed ? "unknown" : "not-installed",
    detail: combined.trim() || `launchctl exited with code ${result.exitCode}`,
  };
}

/** Parses key=value output from `systemctl --user show`. */
export function parseSystemdShowProperties(output: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const line of output.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    props[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return props;
}

/** Locale-safe parser for `systemctl --user show --property=LoadState,ActiveState,SubState,UnitFileState,MainPID,ExecMainStatus`. */
export function parseLinuxSystemdShowStatus(
  installed: boolean,
  showResult: CommandResult,
  filePath: string,
  linger?: boolean,
  serviceName = LINUX_SERVICE_UNIT,
): ServiceStatusResult {
  const errText = `${showResult.stderr}\n${showResult.stdout}`.trim();
  if (/failed to connect to bus|not been booted with systemd|system has not been booted/i.test(errText)) {
    return {
      platform: "linux",
      serviceName,
      filePath,
      installed,
      loaded: false,
      running: false,
      ...(linger !== undefined ? { linger } : {}),
      state: installed ? "unknown" : "not-installed",
      detail: showResult.stderr.trim() || "systemd user session unavailable",
    };
  }

  const props = parseSystemdShowProperties(showResult.stdout);
  const loadState = props.LoadState?.toLowerCase() ?? "";
  const activeState = props.ActiveState?.toLowerCase() ?? "";
  const subState = props.SubState?.toLowerCase() ?? "";
  const unitFileState = props.UnitFileState?.toLowerCase() ?? "";
  const mainPid = Number(props.MainPID);
  const execStatus = props.ExecMainStatus;

  const loaded = loadState === "loaded";
  const running = activeState === "active" && (subState === "" || subState === "running" || subState === "exited");
  const enabled =
    unitFileState === "enabled" || unitFileState === "enabled-runtime"
      ? true
      : unitFileState === "disabled" || unitFileState === "masked"
        ? false
        : undefined;
  const pid = Number.isSafeInteger(mainPid) && mainPid > 0 ? mainPid : undefined;

  if (!installed && !loaded && !running) {
    return {
      platform: "linux",
      serviceName,
      filePath,
      installed: false,
      loaded: false,
      running: false,
      ...(linger !== undefined ? { linger } : {}),
      state: "not-installed",
    };
  }

  const detailParts: string[] = [];
  if (!running && activeState) {
    detailParts.push(subState ? `${activeState} (${subState})` : activeState);
    if (execStatus && execStatus !== "0") detailParts.push(`exit ${execStatus}`);
  }

  return {
    platform: "linux",
    serviceName,
    filePath,
    installed,
    loaded,
    running,
    ...(enabled !== undefined ? { enabled } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(linger !== undefined ? { linger } : {}),
    state: running ? "running" : "stopped",
    ...(detailParts.length > 0 ? { detail: detailParts.join(", ") } : {}),
  };
}

export function parseLinuxServiceStatus(
  installed: boolean,
  isActiveResult: CommandResult,
  statusResult: CommandResult,
  filePath: string,
  linger?: boolean,
  serviceName = LINUX_SERVICE_UNIT,
): ServiceStatusResult {
  if (/^LoadState=/m.test(statusResult.stdout) || /^ActiveState=/m.test(statusResult.stdout)) {
    return parseLinuxSystemdShowStatus(installed, statusResult, filePath, linger, serviceName);
  }
  const activeText = isActiveResult.stdout.trim().toLowerCase();
  const statusText = statusResult.stdout;
  const statusErr = `${statusResult.stderr}\n${isActiveResult.stderr}`.trim();

  if (/failed to connect to bus|not been booted with systemd/i.test(`${statusText}\n${statusErr}`)) {
    return {
      platform: "linux",
      serviceName,
      filePath,
      installed,
      loaded: false,
      running: false,
      ...(linger !== undefined ? { linger } : {}),
      state: installed ? "unknown" : "not-installed",
      detail: statusErr || "systemd user session unavailable",
    };
  }

  const loadedMatch = /^\s*Loaded:\s*loaded\s*\([^;]+;\s*([^;)]+)/im.exec(statusText);
  const notFound = /^\s*Loaded:\s*not-found\b/im.test(statusText) || /could not be found/i.test(statusErr);
  const loaded = Boolean(loadedMatch) || (!notFound && (activeText === "active" || activeText === "activating" || activeText === "failed"));
  const enabledState = loadedMatch?.[1]?.trim().toLowerCase();
  const enabled = enabledState ? enabledState === "enabled" : undefined;

  const pidMatch = /^\s*Main PID:\s*(\d+)/im.exec(statusText);
  const pid = pidMatch?.[1] ? Number(pidMatch[1]) : undefined;
  const running = activeText === "active" || /^\s*Active:\s*active\s*\(running\)/im.test(statusText);

  if (!installed && !loaded && !running) {
    return {
      platform: "linux",
      serviceName,
      filePath,
      installed: false,
      loaded: false,
      running: false,
      ...(linger !== undefined ? { linger } : {}),
      state: "not-installed",
    };
  }

  const activeLine = /^\s*Active:\s*(.+)$/im.exec(statusText)?.[1]?.trim();
  return {
    platform: "linux",
    serviceName,
    filePath,
    installed,
    loaded,
    running,
    ...(enabled !== undefined ? { enabled } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(linger !== undefined ? { linger } : {}),
    state: running ? "running" : "stopped",
    ...(!running && (activeText || activeLine) ? { detail: activeLine || activeText } : {}),
  };
}

export function parseWindowsServiceStatus(
  wrapperExists: boolean,
  queryResult: CommandResult,
  filePath: string,
): ServiceStatusResult {
  const combined = `${queryResult.stdout}\n${queryResult.stderr}`.trim();
  if (queryResult.exitCode === 0) {
    const statusMatch = /^\s*(?:Status|状态)\s*:\s*(.+)$/im.exec(queryResult.stdout);
    const rawStatus = statusMatch?.[1]?.trim();
    const lower = rawStatus?.toLowerCase() ?? "";
    const running = lower === "running" || rawStatus === "正在运行";
    const disabled = lower === "disabled" || rawStatus === "已禁用";
    const detail = !wrapperExists
      ? "scheduled task exists, wrapper script missing"
      : !running && rawStatus
        ? rawStatus
        : undefined;

    return {
      platform: "win32",
      serviceName: WINDOWS_TASK_NAME,
      filePath,
      installed: true,
      loaded: true,
      running,
      enabled: !disabled,
      state: running ? "running" : "stopped",
      ...(detail ? { detail } : {}),
    };
  }

  if (/cannot find|does not exist|找不到/i.test(combined)) {
    return {
      platform: "win32",
      serviceName: WINDOWS_TASK_NAME,
      filePath,
      installed: wrapperExists,
      loaded: false,
      running: false,
      state: wrapperExists ? "stopped" : "not-installed",
      ...(wrapperExists ? { detail: "wrapper script exists, scheduled task not registered" } : {}),
    };
  }

  return {
    platform: "win32",
    serviceName: WINDOWS_TASK_NAME,
    filePath,
    installed: wrapperExists,
    loaded: false,
    running: false,
    state: wrapperExists ? "unknown" : "not-installed",
    detail: combined || `schtasks exited with code ${queryResult.exitCode}`,
  };
}

export function formatServiceStatus(status: ServiceStatusResult): string {
  const style = stdoutStyle();
  const dot = status.running ? style.green("●") : style.dim("○");
  const stateLine = `${dot} ${status.state}${status.pid !== undefined ? ` (PID ${status.pid})` : ""}${status.detail ? ` — ${status.detail}` : ""}`;
  const lines = [
    "",
    `  Service:   ${status.serviceName}`,
    `  State:     ${stateLine}`,
    `  Installed: ${status.installed ? `yes (${status.filePath})` : `no (${status.filePath})`}`,
    `  Loaded:    ${status.loaded ? "yes" : "no"}`,
    ...(status.enabled !== undefined ? [`  Enabled:   ${status.enabled ? "yes" : "no"}`] : []),
    ...(status.linger !== undefined
      ? [
          `  Linger:    ${status.linger ? "enabled" : "disabled (SSH logout will stop this service; run: sudo loginctl enable-linger $USER)"}`,
        ]
      : []),
    "",
  ];
  return lines.join("\n");
}


const SYSTEMD_SHOW_PROPS = "LoadState,ActiveState,SubState,UnitFileState,MainPID,ExecMainStatus";

interface StatusQuery {
  runner: CommandRunner;
  fs: ServiceFs;
  deps: ServiceDeps;
  filePath: string;
  installed: boolean;
  /** Read `systemctl status` text when `show` answers with no properties. Only the host's status asks for it. */
  statusTextFallback: boolean;
}

async function queryLaunchdStatus(ctx: ServiceContext, name: string, query: StatusQuery): Promise<ServiceStatusResult> {
  const result = await query.runner("launchctl", ["print", `gui/${ctx.uid}/${name}`]);
  if (result.exitCode !== 0 && isLegacyLaunchctlUnsupported(result)) {
    const legacy = await query.runner("launchctl", ["list", name]);
    return parseMacServiceStatus(query.installed, legacy, query.filePath, true, name);
  }
  return parseMacServiceStatus(query.installed, result, query.filePath, false, name);
}

async function querySystemdStatus(ctx: ServiceContext, name: string, query: StatusQuery): Promise<ServiceStatusResult> {
  const { runner, installed, filePath } = query;
  const showResult = await runner("systemctl", ["--user", "show", `--property=${SYSTEMD_SHOW_PROPS}`, name]);
  const linger = query.deps.checkLinger
    ? await query.deps.checkLinger(ctx.user)
    : await checkLinuxLinger({ user: ctx.user, runner, fs: query.fs });
  if (
    !query.statusTextFallback ||
    /^LoadState=/m.test(showResult.stdout) ||
    /^ActiveState=/m.test(showResult.stdout) ||
    /failed to connect to bus|not been booted with systemd/i.test(`${showResult.stdout}\n${showResult.stderr}`)
  ) {
    return parseLinuxSystemdShowStatus(installed, showResult, filePath, linger, name);
  }
  // Compatibility fallback if a runner/environment only supports status text.
  const isActiveResult = await runner("systemctl", ["--user", "is-active", name]);
  return parseLinuxServiceStatus(installed, isActiveResult, showResult, filePath, linger, name);
}

async function queryScheduledTaskStatus(name: string, query: StatusQuery): Promise<ServiceStatusResult> {
  const queryResult = await query.runner("schtasks", ["/Query", "/TN", name, "/V", "/FO", "LIST"]);
  return parseWindowsServiceStatus(query.installed, queryResult, query.filePath);
}

async function queryServiceStatus(
  ctx: ServiceContext,
  service: ServiceSpec,
  deps: ServiceDeps,
  options: { statusTextFallback: boolean },
): Promise<ServiceStatusResult> {
  const filePath = resolveUnitFilePath(ctx, service);
  const fsImpl = deps.fs ?? DEFAULT_FS;
  const query: StatusQuery = {
    runner: deps.runner ?? defaultRunner,
    fs: fsImpl,
    deps,
    filePath,
    installed: fsImpl.existsSync(filePath),
    statusTextFallback: options.statusTextFallback,
  };
  const name = unitName(ctx.platform, service);
  switch (ctx.platform) {
    case "darwin":
      return queryLaunchdStatus(ctx, name, query);
    case "linux":
      return querySystemdStatus(ctx, name, query);
    case "win32":
      return queryScheduledTaskStatus(name, query);
  }
}

export async function getServiceStatus(
  options: ServiceContextOptions = {},
  deps: ServiceDeps = {},
): Promise<ServiceStatusResult> {
  return queryServiceStatus(resolveServiceContext(options), HOST_SERVICE, deps, { statusTextFallback: true });
}

export async function getGatewayServiceStatus(
  options: ServiceContextOptions = {},
  deps: ServiceDeps = {},
): Promise<ServiceStatusResult | undefined> {
  const ctx = resolveServiceContext(options);
  if (!isServiceSupported(GATEWAY_SERVICE, ctx.platform)) return undefined;
  return queryServiceStatus(ctx, GATEWAY_SERVICE, deps, { statusTextFallback: false });
}

export function unitMatchesHome(platform: ServicePlatform, fileContent: string, ctx: ServiceContext): boolean {
  const configuredHome = extractHomeFromServiceFile(platform, fileContent);
  if (!ctx.isCustomLinkshellHome) {
    return (
      configuredHome === undefined ||
      normalizePathForCompare(platform, configuredHome) === normalizePathForCompare(platform, ctx.linkshellHome)
    );
  }
  if (configuredHome === undefined) return false;
  return normalizePathForCompare(platform, configuredHome) === normalizePathForCompare(platform, ctx.linkshellHome);
}

/**
 * Returns the OS service status scoped strictly to `options.linkshellHome`.
 * If an installed service unit targets a DIFFERENT `LINKSHELL_HOME`, reports `not-installed`
 * so isolated profiles/tests never inherit or interfere with the default `~/.linkshell` service.
 */
export async function getHomeServiceStatus(
  options: ServiceContextOptions = {},
  deps: ServiceDeps = {},
): Promise<ServiceStatusResult> {
  const ctx = resolveServiceContext(options);
  const fsImpl = deps.fs ?? DEFAULT_FS;
  const status = await getServiceStatus(options, deps);
  if (!status.installed) return status;
  try {
    const content = fsImpl.readFileSync(status.filePath, "utf8");
    if (!unitMatchesHome(ctx.platform, content, ctx)) {
      return {
        platform: ctx.platform,
        serviceName: status.serviceName,
        filePath: status.filePath,
        installed: false,
        loaded: false,
        running: false,
        state: "not-installed",
      };
    }
  } catch {}
  return status;
}

export async function runServiceStatus(
  options: ServiceContextOptions & { json?: boolean } = {},
  deps: ServiceDeps = {},
): Promise<ServiceStatusResult> {
  const status = await getServiceStatus(options, deps);
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  stdout(options.json ? `${JSON.stringify(status, null, 2)}\n` : formatServiceStatus(status));
  return status;
}
