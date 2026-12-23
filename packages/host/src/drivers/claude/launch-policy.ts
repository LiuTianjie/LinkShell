import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { RpcError } from "@linkshell/wire";
import { noteUnknown } from "./unknowns.js";

const execFileAsync = promisify(execFile);

export const LAUNCH_POLICY_STATE_KEY = "launchPolicy";

/**
 * CLI restrictions that Claude Code enforces per-process rather than persisting in
 * the session transcript, and that `claude-agent-acp` cannot faithfully enforce on
 * remote `session/resume`. Takeover must refuse before yielding the desktop.
 */
const UNREPRESENTABLE_BOOLEAN_FLAGS = new Set([
  "--strict-mcp-config",
]);

const UNREPRESENTABLE_SINGLE_VALUE_FLAGS = new Set([
  "--settings",
  "--setting-sources",
  "--system-prompt",
  "--system-prompt-file",
  "--append-system-prompt",
  "--append-system-prompt-file",
  "--max-turns",
  "--max-budget-usd",
]);

const UNREPRESENTABLE_VARIADIC_FLAGS = new Set([
  "--mcp-config",
]);

/**
 * Restrictions that are one flag without a value. The adapter's Claude is
 * started with the same flag (the SDK's `extraArgs`), so a session taken over
 * runs under the restriction it was started with:
 * - `--restricted`: no command-running tools or WebFetch, file tools confined to the working directories, no bypassPermissions;
 * - `--safe-mode`: only the organization's managed hooks and plugins;
 * - `--bare`: no hooks, plugins, memory or CLAUDE.md discovery.
 */
const PASSED_ON_BOOLEAN_FLAGS = new Set([
  "--restricted",
  "--safe-mode",
  "--bare",
]);

/** Flags that pick, make or print a session. A reclaim names its session itself and a takeover has no terminal: never replayed. */
const SESSION_BOOLEAN_FLAGS = new Set([
  "-c",
  "--continue",
  "--fork-session",
  "--teleport",
  "--tmux",
  "--init",
  "--init-only",
  "--maintenance",
  "-v",
  "--version",
  "-h",
  "--help",
]);

const claudeToolsSpecSchema = z.union([
  z.array(z.string()),
  z.object({ type: z.literal("preset"), preset: z.literal("claude_code") }),
]);

export const claudeLaunchPolicySchema = z.object({
  allowedTools: z.array(z.string()).optional(),
  disallowedTools: z.array(z.string()).optional(),
  tools: claudeToolsSpecSchema.optional(),
  allowDangerouslySkipPermissions: z.boolean().optional(),
  additionalDirs: z.array(z.string()).optional(),
  /** Restrictions passed to the adapter's Claude as the same flags, without their dashes ("restricted"). */
  cliFlags: z.array(z.string()).optional(),
  /** `--plugin-dir`: plugins of this session only. */
  pluginDirs: z.array(z.string()).optional(),
  /** `--fallback-model`, as written (a comma-separated list, in order). */
  fallbackModel: z.string().optional(),
  /** Flags this driver doesn't know. Kept for the terminal as written (in `reclaimArgs`); a takeover runs without them. */
  unknownFlags: z.array(z.string()).optional(),
  unrepresentableFlags: z.array(z.string()).default([]),
  reclaimArgs: z.array(z.string()).default([]),
});

export type ClaudeLaunchPolicy = z.infer<typeof claudeLaunchPolicySchema>;

/** Splits comma-separated tool patterns without breaking commas inside `Tool(...)` rules. */
function splitToolPatterns(raw: string): string[] {
  const items: string[] = [];
  let current = "";
  let depth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "(") {
      depth += 1;
      current += ch;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === "," && depth === 0) {
      const trimmed = current.trim();
      if (trimmed) items.push(trimmed);
      current = "";
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) items.push(tail);
  return items;
}

function dedupe(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function consumeVariadic(args: readonly string[], startIndex: number): { values: string[]; nextIndex: number } {
  const values: string[] = [];
  let index = startIndex;
  while (index < args.length) {
    const token = args[index]!;
    if (token === "--" || token.startsWith("-")) break;
    values.push(token);
    index += 1;
  }
  return { values, nextIndex: index - 1 };
}

function splitFlagToken(token: string): { flag: string; inlineValue?: string } {
  const eq = token.indexOf("=");
  if (eq === -1) return { flag: token };
  return { flag: token.slice(0, eq), inlineValue: token.slice(eq + 1) };
}

/**
 * Extracts per-invocation Claude Code tool & directory restrictions from CLI args,
 * classifies whether remote ACP resume can enforce them, and builds the exact args
 * to replay when reclaiming the desktop TUI.
 */
/**
 * Known Claude CLI flags that consume one following value token when not written as `--flag=value`.
 * Used when `stopAtPositional` is enabled (best-effort `ps` argv) so a flag's value is not mistaken
 * for the start of a positional prompt, while still stopping once a real positional prompt begins.
 */
const KNOWN_SINGLE_VALUE_FLAGS = new Set([
  "--resume",
  "-r",
  "--session-id",
  "--model",
  "--fallback-model",
  "--permission-mode",
  "--output-format",
  "--input-format",
  "--effort",
  "--name",
  "--cwd",
  "--worktree",
  "-w",
  "--agent",
  "--agents",
  "--print",
  "-p",
  "--plugin-dir",
  "--from-pr",
  "--remote",
  "--bg",
  "--cloud",
]);

export function parseClaudeLaunchPolicy(
  args: readonly string[],
  options?: { cwd?: string; stopAtPositional?: boolean },
): ClaudeLaunchPolicy {
  const allowedTools: string[] = [];
  const disallowedTools: string[] = [];
  const additionalDirs: string[] = [];
  const unrepresentableFlags: string[] = [];
  const reclaimArgs: string[] = [];
  const cliFlags: string[] = [];
  const pluginDirs: string[] = [];
  const unknownFlags: string[] = [];
  let fallbackModel: string | undefined;
  let tools: ClaudeLaunchPolicy["tools"];
  let allowDangerouslySkipPermissions = false;
  /** The value of a flag that takes one, written `--flag=value` or as the next token. */
  const valueAt = (index: number, inlineValue: string | undefined): { value?: string; next: number } => {
    if (inlineValue !== undefined) return { value: inlineValue, next: index };
    const next = args[index + 1];
    return next !== undefined && next !== "--" && !next.startsWith("-") ? { value: next, next: index + 1 } : { next: index };
  };

  const pushUnique = (list: string[], item: string) => {
    if (!list.includes(item)) list.push(item);
  };

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--") break;
    if (!token.startsWith("-")) {
      if (options?.stopAtPositional) break;
      continue;
    }

    const { flag, inlineValue } = splitFlagToken(token);

    if (flag === "--allowedTools" || flag === "--allowed-tools") {
      if (inlineValue !== undefined) {
        const parsed = splitToolPatterns(inlineValue);
        allowedTools.push(...parsed);
        reclaimArgs.push("--allowedTools", inlineValue);
      } else {
        const { values, nextIndex } = consumeVariadic(args, i + 1);
        if (values.length > 0) {
          for (const value of values) allowedTools.push(...splitToolPatterns(value));
          reclaimArgs.push("--allowedTools", ...values);
          i = nextIndex;
        }
      }
      continue;
    }

    if (flag === "--disallowedTools" || flag === "--disallowed-tools") {
      if (inlineValue !== undefined) {
        const parsed = splitToolPatterns(inlineValue);
        disallowedTools.push(...parsed);
        reclaimArgs.push("--disallowedTools", inlineValue);
      } else {
        const { values, nextIndex } = consumeVariadic(args, i + 1);
        if (values.length > 0) {
          for (const value of values) disallowedTools.push(...splitToolPatterns(value));
          reclaimArgs.push("--disallowedTools", ...values);
          i = nextIndex;
        }
      }
      continue;
    }

    if (flag === "--tools") {
      if (inlineValue !== undefined) {
        const trimmed = inlineValue.trim();
        if (trimmed === "") {
          tools = [];
          reclaimArgs.push("--tools", "");
        } else if (trimmed === "default") {
          tools = { type: "preset", preset: "claude_code" };
          reclaimArgs.push("--tools", "default");
        } else {
          const parsed = dedupe(splitToolPatterns(trimmed));
          tools = parsed;
          reclaimArgs.push("--tools", parsed.join(","));
        }
      } else {
        const next = args[i + 1];
        if (next === "") {
          tools = [];
          reclaimArgs.push("--tools", "");
          i += 1;
        } else {
          const { values, nextIndex } = consumeVariadic(args, i + 1);
          if (values.length > 0) {
            if (values.length === 1 && values[0]!.trim() === "default") {
              tools = { type: "preset", preset: "claude_code" };
              reclaimArgs.push("--tools", "default");
            } else {
              const parsed = dedupe(values.flatMap((value) => splitToolPatterns(value)));
              tools = parsed;
              reclaimArgs.push("--tools", parsed.join(","));
            }
            i = nextIndex;
          }
        }
      }
      continue;
    }

    if (flag === "--allow-dangerously-skip-permissions") {
      allowDangerouslySkipPermissions = true;
      reclaimArgs.push("--allow-dangerously-skip-permissions");
      continue;
    }

    if (flag === "--dangerously-skip-permissions") {
      allowDangerouslySkipPermissions = true;
      reclaimArgs.push("--dangerously-skip-permissions");
      continue;
    }

    if (flag === "--add-dir") {
      const addResolved = (rawDir: string) => {
        const trimmed = rawDir.trim();
        if (!trimmed) return;
        const resolvedDir = options?.cwd && !isAbsolute(trimmed) ? resolve(options.cwd, trimmed) : trimmed;
        additionalDirs.push(resolvedDir);
        reclaimArgs.push("--add-dir", trimmed);
      };
      if (inlineValue !== undefined) {
        addResolved(inlineValue);
      } else {
        const { values, nextIndex } = consumeVariadic(args, i + 1);
        for (const value of values) addResolved(value);
        if (values.length > 0) i = nextIndex;
      }
      continue;
    }

    if (PASSED_ON_BOOLEAN_FLAGS.has(flag)) {
      if (!cliFlags.includes(flag.slice(2))) {
        cliFlags.push(flag.slice(2));
        reclaimArgs.push(flag);
      }
      continue;
    }

    if (flag === "--plugin-dir") {
      const { value, next } = valueAt(i, inlineValue);
      i = next;
      const dir = value?.trim();
      if (dir) {
        pluginDirs.push(options?.cwd && !isAbsolute(dir) ? resolve(options.cwd, dir) : dir);
        reclaimArgs.push("--plugin-dir", dir);
      }
      continue;
    }

    if (flag === "--fallback-model") {
      const { value, next } = valueAt(i, inlineValue);
      i = next;
      if (value?.trim()) {
        // (Said twice: the last one counts, as for Claude.)
        if (fallbackModel !== undefined) reclaimArgs.splice(reclaimArgs.indexOf("--fallback-model"), 2);
        fallbackModel = value.trim();
        reclaimArgs.push("--fallback-model", fallbackModel);
      }
      continue;
    }

    if (UNREPRESENTABLE_BOOLEAN_FLAGS.has(flag)) {
      pushUnique(unrepresentableFlags, flag);
      reclaimArgs.push(flag);
      continue;
    }

    if (UNREPRESENTABLE_SINGLE_VALUE_FLAGS.has(flag)) {
      pushUnique(unrepresentableFlags, flag);
      if (inlineValue !== undefined) {
        reclaimArgs.push(flag, inlineValue);
      } else {
        const next = args[i + 1];
        if (next !== undefined && next !== "--" && !next.startsWith("-")) {
          reclaimArgs.push(flag, next);
          i += 1;
        } else {
          reclaimArgs.push(flag);
        }
      }
      continue;
    }

    if (UNREPRESENTABLE_VARIADIC_FLAGS.has(flag)) {
      pushUnique(unrepresentableFlags, flag);
      if (inlineValue !== undefined) {
        reclaimArgs.push(flag, inlineValue);
      } else {
        const { values, nextIndex } = consumeVariadic(args, i + 1);
        reclaimArgs.push(flag, ...values);
        if (values.length > 0) i = nextIndex;
      }
      continue;
    }

    if (KNOWN_SINGLE_VALUE_FLAGS.has(flag)) {
      if (options?.stopAtPositional) i = valueAt(i, inlineValue).next;
      continue;
    }
    if (SESSION_BOOLEAN_FLAGS.has(flag)) continue;

    // A flag this driver has no word for: a newer Claude's, or one that only matters to the terminal.
    // It may be a restriction, so it isn't dropped: the terminal gets it back as it was written.
    noteUnknown(`launch flag ${flag.slice(0, 40)}`);
    // (A `ps` line is only read for the restrictions it shows: nothing of it is replayed, and
    // the tokens after a flag can be the prompt.)
    if (options?.stopAtPositional) continue;
    pushUnique(unknownFlags, flag);
    const { value, next } = valueAt(i, inlineValue);
    if (inlineValue !== undefined) reclaimArgs.push(token);
    // What follows is its value, or the prompt. A prompt given again would be sent again, and
    // one reads as words with spaces between them: those are left out, a single word is kept.
    else if (value !== undefined && !/\s/.test(value)) {
      reclaimArgs.push(flag, value);
      i = next;
    } else reclaimArgs.push(flag);
  }

  const dedupedAllowed = dedupe(allowedTools);
  const dedupedDisallowed = dedupe(disallowedTools);
  const dedupedDirs = dedupe(additionalDirs);

  return {
    ...(dedupedAllowed.length > 0 ? { allowedTools: dedupedAllowed } : {}),
    ...(dedupedDisallowed.length > 0 ? { disallowedTools: dedupedDisallowed } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(allowDangerouslySkipPermissions ? { allowDangerouslySkipPermissions: true } : {}),
    ...(dedupedDirs.length > 0 ? { additionalDirs: dedupedDirs } : {}),
    ...(cliFlags.length > 0 ? { cliFlags } : {}),
    ...(pluginDirs.length > 0 ? { pluginDirs: dedupe(pluginDirs) } : {}),
    ...(fallbackModel !== undefined ? { fallbackModel } : {}),
    ...(unknownFlags.length > 0 ? { unknownFlags } : {}),
    unrepresentableFlags,
    reclaimArgs,
  };
}

export function isEmptyLaunchPolicy(policy: ClaudeLaunchPolicy | undefined): boolean {
  if (!policy) return true;
  return (
    !policy.allowedTools?.length &&
    !policy.disallowedTools?.length &&
    policy.tools === undefined &&
    !policy.allowDangerouslySkipPermissions &&
    !policy.additionalDirs?.length &&
    !policy.cliFlags?.length &&
    !policy.pluginDirs?.length &&
    policy.fallbackModel === undefined &&
    !policy.unknownFlags?.length &&
    policy.unrepresentableFlags.length === 0 &&
    policy.reclaimArgs.length === 0
  );
}

export function serializeLaunchPolicy(policy: ClaudeLaunchPolicy): string {
  return JSON.stringify(policy);
}

export function deserializeLaunchPolicy(raw: string | undefined): ClaudeLaunchPolicy | undefined {
  if (!raw) return undefined;
  try {
    const parsed = claudeLaunchPolicySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Refuses remote takeover before yielding the desktop when the session carries CLI
 * restrictions that `claude-agent-acp` cannot faithfully enforce.
 */
export function assertRemoteTakeoverCompatible(policy: ClaudeLaunchPolicy | undefined): void {
  if (!policy || policy.unrepresentableFlags.length === 0) return;
  throw RpcError.app(
    "policy_incompatible",
    `这个 Claude 会话带有无法在远程接管中保持的启动限制（${policy.unrepresentableFlags.join("、")}）；为避免突破原限制，未接管，请继续在电脑终端操作。`,
    { flags: policy.unrepresentableFlags },
  );
}

/** Maps representable `ClaudeLaunchPolicy` fields onto `claude-agent-acp` `session/resume` `_meta`. */
export function launchPolicyResumeMeta(policy: ClaudeLaunchPolicy | undefined): {
  claudeCodeOptions?: Record<string, unknown>;
  additionalRoots?: string[];
} {
  if (!policy) return {};
  const claudeCodeOptions: Record<string, unknown> = {};
  if (policy.allowedTools?.length) claudeCodeOptions.allowedTools = policy.allowedTools;
  if (policy.disallowedTools?.length) claudeCodeOptions.disallowedTools = policy.disallowedTools;
  if (policy.tools !== undefined) claudeCodeOptions.tools = policy.tools;
  if (policy.allowDangerouslySkipPermissions) claudeCodeOptions.allowDangerouslySkipPermissions = true;
  // The SDK starts Claude with these as `--<name>`: the flags the session's own Claude was started with.
  if (policy.cliFlags?.length) claudeCodeOptions.extraArgs = Object.fromEntries(policy.cliFlags.map((name) => [name, null]));
  if (policy.pluginDirs?.length) claudeCodeOptions.plugins = policy.pluginDirs.map((path) => ({ type: "local", path }));
  if (policy.fallbackModel !== undefined) claudeCodeOptions.fallbackModel = policy.fallbackModel;

  return {
    ...(Object.keys(claudeCodeOptions).length > 0 ? { claudeCodeOptions } : {}),
    ...(policy.additionalDirs?.length ? { additionalRoots: policy.additionalDirs } : {}),
  };
}

/**
 * Best-effort tokenizer for a POSIX `ps -ww -o command=` line.
 * Handles simple single/double quotes and backslash escapes when present.
 */
export function parseCommandLineArgs(commandLine: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;
  let started = false;

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      started = true;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      started = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) tokens.push(current);
  // Drop argv[0] (the executable path); keep all subsequent flags/args.
  return tokens.slice(1);
}

/** Best-effort argv lookup for an unmanaged Claude holder process. */
export async function readProcessArgs(pid: number): Promise<string[] | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    if (process.platform === "linux") {
      const raw = await readFile(`/proc/${pid}/cmdline`, "utf8");
      if (!raw) return undefined;
      const parts = raw.split("\0");
      if (parts.at(-1) === "") parts.pop();
      return parts.slice(1);
    }
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("/bin/ps", ["-ww", "-o", "command=", "-p", String(pid)], {
        timeout: 3000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const trimmed = stdout.trim();
      if (!trimmed) return undefined;
      return parseCommandLineArgs(trimmed);
    }
    return undefined;
  } catch {
    return undefined;
  }
}
