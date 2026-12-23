// The systemd user unit: writing one, and reading a value back out of an installed one.
// What systemctl is asked to do with it is in plan.ts and managed.ts.
import { posix } from "node:path";
import { hostForegroundArgs, type ServiceContext } from "../context.js";
import { buildServiceEnvironment, sanitizeControlChars } from "./common.js";

function formatSystemdPathOrValue(value: string): string {
  return sanitizeControlChars(value).replace(/%/g, "%%");
}

function formatSystemdExecArg(arg: string): string {
  const escaped = sanitizeControlChars(arg)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/%/g, "%%")
    .replace(/\$/g, "$$");
  return arg === "" || /[\s"'\\$%;]/.test(arg) ? `"${escaped}"` : escaped;
}

function formatSystemdEnvAssignment(key: string, value: string): string {
  const escaped = sanitizeControlChars(value)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/%/g, "%%");
  return `Environment="${key}=${escaped}"`;
}

export function buildSystemdUnit(
  ctx: ServiceContext,
  options?: { description?: string; args?: string[]; logName?: string; includeGateway?: boolean },
): string {
  const execParts = [ctx.nodePath, ...(options?.args ?? hostForegroundArgs(ctx))].map(formatSystemdExecArg);
  const logPath = posix.join(ctx.linkshellHome, options?.logName ?? "host.log");
  const envEntries = Object.entries(buildServiceEnvironment(ctx, options?.includeGateway ?? true));

  const lines: string[] = [
    "[Unit]",
    `Description=${sanitizeControlChars(options?.description ?? "LinkShell Host")}`,
    "After=network-online.target",
    "Wants=network-online.target",
    "StartLimitIntervalSec=60",
    "StartLimitBurst=5",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${formatSystemdPathOrValue(ctx.homeDir)}`,
    `ExecStart=${execParts.join(" ")}`,
    "Restart=on-failure",
    "RestartSec=3",
    "KillMode=mixed",
    "TimeoutStopSec=15",
    `StandardOutput=append:${formatSystemdPathOrValue(logPath)}`,
    `StandardError=append:${formatSystemdPathOrValue(logPath)}`,
    ...envEntries.map(([key, value]) => formatSystemdEnvAssignment(key, value)),
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ];

  return lines.join("\n");
}

function unescapeSystemdEnvValue(value: string): string {
  return value.replace(/%%/g, "%").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

export function extractHomeFromSystemdUnit(content: string): string | undefined {
  const match = /^\s*Environment="LINKSHELL_HOME=((?:\\.|[^"\\])*)"$/m.exec(content);
  if (!match?.[1]) return undefined;
  return unescapeSystemdEnvValue(match[1]);
}

export function extractGatewayFromSystemdUnit(content: string): string | undefined {
  const match = /^\s*Environment="LINKSHELL_GATEWAY=([^"]*)"$/m.exec(content);
  if (!match?.[1]) return undefined;
  return unescapeSystemdEnvValue(match[1]);
}
