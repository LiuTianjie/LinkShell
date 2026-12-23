// What installing or removing a service would do, as data: the unit file, where it goes and the commands for
// the platform's service manager, plus the dry-run text that shows a plan. Nothing here touches the system.
import {
  GATEWAY_SERVICE,
  HOST_SERVICE,
  gatewayForegroundArgs,
  hostForegroundArgs,
  isServiceSupported,
  platformPath,
  resolveServiceContext,
  resolveUnitFilePath,
  unitName,
  type InstallServicePlan,
  type ServiceCommand,
  type ServiceContext,
  type ServiceContextOptions,
  type ServiceSpec,
  type UninstallServicePlan,
} from "./context.js";
import { buildUnitFile } from "./units.js";

function installCommands(
  ctx: ServiceContext,
  name: string,
  filePath: string,
): Pick<InstallServicePlan, "commands" | "fallbackCommands"> {
  switch (ctx.platform) {
    case "darwin": {
      const domain = `gui/${ctx.uid}`;
      return {
        commands: [
          { command: "launchctl", args: ["bootout", `${domain}/${name}`], ignoreFailure: true },
          { command: "launchctl", args: ["bootstrap", domain, filePath] },
        ],
        fallbackCommands: [
          { command: "launchctl", args: ["unload", "-w", filePath], ignoreFailure: true },
          { command: "launchctl", args: ["load", "-w", filePath] },
        ],
      };
    }
    case "linux":
      return {
        commands: [
          { command: "systemctl", args: ["--user", "daemon-reload"] },
          { command: "systemctl", args: ["--user", "enable", "--now", name] },
        ],
      };
    case "win32":
      return {
        commands: [
          {
            command: "schtasks",
            args: ["/Create", "/F", "/TN", name, "/SC", "ONLOGON", "/RL", "LIMITED", "/TR", `"${filePath}"`],
          },
          { command: "schtasks", args: ["/Run", "/TN", name] },
        ],
      };
  }
}

function uninstallCommands(
  ctx: ServiceContext,
  name: string,
  filePath: string,
): Pick<UninstallServicePlan, "commands" | "postRemoveCommands" | "fallbackCommands"> {
  switch (ctx.platform) {
    case "darwin":
      return {
        commands: [{ command: "launchctl", args: ["bootout", `gui/${ctx.uid}/${name}`], ignoreFailure: true }],
        fallbackCommands: [{ command: "launchctl", args: ["unload", "-w", filePath], ignoreFailure: true }],
      };
    case "linux":
      return {
        commands: [{ command: "systemctl", args: ["--user", "disable", "--now", name], ignoreFailure: true }],
        postRemoveCommands: [{ command: "systemctl", args: ["--user", "daemon-reload"], ignoreFailure: true }],
      };
    case "win32":
      return {
        commands: [
          { command: "schtasks", args: ["/End", "/TN", name], ignoreFailure: true },
          { command: "schtasks", args: ["/Delete", "/F", "/TN", name], ignoreFailure: true },
        ],
      };
  }
}

function installPlan(ctx: ServiceContext, service: ServiceSpec, args: string[]): InstallServicePlan {
  const name = unitName(ctx.platform, service);
  const filePath = resolveUnitFilePath(ctx, service);
  const unit = buildUnitFile(ctx, service, args);
  return {
    platform: ctx.platform,
    serviceName: name,
    filePath,
    fileContent: unit.content,
    fileMode: unit.mode,
    logPath: platformPath(ctx.platform).join(ctx.linkshellHome, service.logName),
    linkshellHome: ctx.linkshellHome,
    ...installCommands(ctx, name, filePath),
  };
}

function uninstallPlan(ctx: ServiceContext, service: ServiceSpec): UninstallServicePlan {
  const name = unitName(ctx.platform, service);
  const filePath = resolveUnitFilePath(ctx, service);
  return {
    platform: ctx.platform,
    serviceName: name,
    filePath,
    ...uninstallCommands(ctx, name, filePath),
  };
}

export function planInstallService(options: ServiceContextOptions = {}): InstallServicePlan {
  const ctx = resolveServiceContext(options);
  return installPlan(ctx, HOST_SERVICE, hostForegroundArgs(ctx));
}

export function planUninstallService(options: ServiceContextOptions = {}): UninstallServicePlan {
  return uninstallPlan(resolveServiceContext(options), HOST_SERVICE);
}

export function planInstallGatewayService(
  options: ServiceContextOptions & { port?: number; host?: string } = {},
): InstallServicePlan {
  const ctx = resolveServiceContext(options);
  if (!isServiceSupported(GATEWAY_SERVICE, ctx.platform)) {
    throw new Error("Gateway user service installation is supported on Linux (systemd --user) and macOS (launchd).");
  }
  const port = options.port ?? 8787;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid --port value "${port}". Expected 1-65535.`);
  }
  const host = options.host?.trim() || undefined;
  return installPlan(ctx, GATEWAY_SERVICE, gatewayForegroundArgs(ctx, port, host));
}

export function planUninstallGatewayService(options: ServiceContextOptions = {}): UninstallServicePlan {
  const ctx = resolveServiceContext(options);
  if (!isServiceSupported(GATEWAY_SERVICE, ctx.platform)) {
    throw new Error("Gateway user service management is supported on Linux (systemd --user) and macOS (launchd).");
  }
  return uninstallPlan(ctx, GATEWAY_SERVICE);
}

function quoteDisplayArg(arg: string): string {
  return arg === "" || /[\s"'\\]/.test(arg) ? `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : arg;
}

export function formatCommand(cmd: ServiceCommand): string {
  return [cmd.command, ...cmd.args].map(quoteDisplayArg).join(" ");
}

export function formatInstallDryRun(plan: InstallServicePlan): string {
  const lines = [
    "",
    "  Dry run — no files written and no commands executed.",
    "",
    `  Service:     ${plan.serviceName}`,
    `  Target file: ${plan.filePath}`,
    `  Log file:    ${plan.logPath}`,
    "",
    "  Generated config:",
    ...plan.fileContent.trimEnd().split(/\r?\n/).map((line) => `  ${line}`),
    "",
    "  Commands to run:",
    ...plan.commands.map((cmd) => `    ${formatCommand(cmd)}${cmd.ignoreFailure ? "  (ignore if not loaded)" : ""}`),
    "",
  ];
  return lines.join("\n");
}

export function formatUninstallDryRun(plan: UninstallServicePlan): string {
  const lines = [
    "",
    "  Dry run — no files removed and no commands executed.",
    "",
    `  Service:          ${plan.serviceName}`,
    `  File to remove:   ${plan.filePath}`,
    "",
    "  Commands to run:",
    ...plan.commands.map((cmd) => `    ${formatCommand(cmd)}${cmd.ignoreFailure ? "  (ignore if not loaded)" : ""}`),
    ...(plan.postRemoveCommands ?? []).map(
      (cmd) => `    ${formatCommand(cmd)}${cmd.ignoreFailure ? "  (ignore if not loaded)" : ""}`,
    ),
    "",
  ];
  return lines.join("\n");
}
