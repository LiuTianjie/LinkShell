// The Windows wrapper script a scheduled task runs: writing one, and reading a value back out of an installed
// one. Only the host has one. What schtasks is asked to do with it is in plan.ts and managed.ts.
import { win32 } from "node:path";
import { hostForegroundArgs, type ServiceContext } from "../context.js";
import { buildServiceEnvironment } from "./common.js";

function assertSafeBatchValue(value: string, label: string): void {
  if (/[\r\n\0"]/.test(value)) {
    throw new Error(`Unsafe character in Windows service ${label}: double quotes and control characters are not allowed in batch scripts.`);
  }
}

function escapeBatchValue(value: string): string {
  assertSafeBatchValue(value, "value");
  return value.replace(/%/g, "%%");
}

function formatBatchArg(arg: string): string {
  assertSafeBatchValue(arg, "argument");
  const escaped = arg.replace(/%/g, "%%");
  if (arg === "" || /[\s&^|<>()%!]/.test(arg)) {
    // Double trailing backslashes before the closing quote so CommandLineToArgvW never treats `\"` as an escaped quote.
    return `"${escaped.replace(/\\+$/, (slashes) => slashes + slashes)}"`;
  }
  return escaped;
}

export function buildWindowsWrapperCmd(ctx: ServiceContext): string {
  const logPath = win32.join(ctx.linkshellHome, "host.log");
  const envEntries = Object.entries(buildServiceEnvironment(ctx));
  const commandParts = [ctx.nodePath, ...hostForegroundArgs(ctx)].map(formatBatchArg);

  const lines: string[] = [
    "@echo off",
    "setlocal",
    "setlocal DisableDelayedExpansion",
    ...envEntries.map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`Invalid Windows service environment variable name "${key}".`);
      }
      return `set "${key}=${escapeBatchValue(value)}"`;
    }),
    `${commandParts.join(" ")} >> "${escapeBatchValue(logPath)}" 2>&1`,
    "",
  ];

  return lines.join("\r\n");
}

export function extractHomeFromWindowsWrapper(content: string): string | undefined {
  const match = /^set "LINKSHELL_HOME=([^"]*)"$/im.exec(content);
  return match?.[1]?.replace(/%%/g, "%");
}

export function extractGatewayFromWindowsWrapper(content: string): string | undefined {
  const match = /^set "LINKSHELL_GATEWAY=([^"]*)"$/m.exec(content);
  return match?.[1]?.replace(/%%/g, "%");
}
