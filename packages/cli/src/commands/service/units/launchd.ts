// The macOS LaunchAgent plist: writing one, and reading a value back out of an installed one.
// What launchctl is asked to do with it is in plan.ts and managed.ts.
import { posix } from "node:path";
import { MACOS_SERVICE_LABEL, hostForegroundArgs, type ServiceContext } from "../context.js";
import { buildServiceEnvironment, sanitizeControlChars } from "./common.js";

function escapeXml(value: string): string {
  return sanitizeControlChars(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildLaunchdPlist(ctx: ServiceContext, options?: { label?: string; args?: string[]; logName?: string; includeGateway?: boolean }): string {
  const label = options?.label ?? MACOS_SERVICE_LABEL;
  const programArgs = [ctx.nodePath, ...(options?.args ?? hostForegroundArgs(ctx))];
  const logPath = posix.join(ctx.linkshellHome, options?.logName ?? "host.log");
  const env = buildServiceEnvironment(ctx, options?.includeGateway ?? true);
  const envEntries = Object.entries(env);

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${escapeXml(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...programArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`),
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${escapeXml(ctx.homeDir)}</string>`,
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>StandardOutPath</key>",
    `  <string>${escapeXml(logPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(logPath)}</string>`,
  ];

  if (envEntries.length > 0) {
    lines.push("  <key>EnvironmentVariables</key>", "  <dict>");
    for (const [key, value] of envEntries) {
      lines.push(`    <key>${escapeXml(key)}</key>`, `    <string>${escapeXml(value)}</string>`);
    }
    lines.push("  </dict>");
  }

  lines.push("</dict>", "</plist>", "");
  return lines.join("\n");
}

/** The value a plist gives one environment variable, with the XML escaping undone. */
export function extractPlistEnvValue(content: string, key: "LINKSHELL_HOME" | "LINKSHELL_GATEWAY"): string | undefined {
  const match = new RegExp(`<key>${key}<\\/key>\\s*<string>([^<]*)<\\/string>`, "m").exec(content);
  if (!match?.[1]) return undefined;
  return match[1]
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}
