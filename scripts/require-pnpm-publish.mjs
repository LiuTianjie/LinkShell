#!/usr/bin/env node
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Publishing with `npm publish` leaves raw `workspace:*` specifiers in package.json,
 * breaking installs for every downstream user. Always require `pnpm publish` (which rewrites
 * `workspace:*` to concrete semver ranges).
 */
export function isPnpmExecPath(execPath) {
  if (typeof execPath !== "string") return false;
  const trimmed = execPath.trim();
  if (!trimmed) return false;
  const base = basename(trimmed.replace(/\\/g, "/")).toLowerCase();
  return /^pnpm(?:\.[cm]?js|\.exe|\.cmd)?$/.test(base);
}

export function assertPnpmPublish(env = process.env) {
  const execPath = env.npm_execpath ?? "";
  if (isPnpmExecPath(execPath)) return;
  throw new Error(
    `Refusing to publish with "${execPath || "(unset npm_execpath)"}". ` +
      'LinkShell packages use `workspace:*` dependencies and MUST be published via `pnpm publish` so workspace ranges are rewritten.',
  );
}

const isMain =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    assertPnpmPublish(process.env);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
