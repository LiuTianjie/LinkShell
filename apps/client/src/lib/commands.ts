import {
  buildSlashCommands,
  extractSlashQuery,
  matchSlashCommands,
  normalizeSlashText,
  parseSlashCommand,
  resolveSlashExecution,
  sideCommandName,
  type Locale,
  type SlashCommandAction,
  type SlashCommandSpec,
  type SlashResolution,
} from "@linkshell/client-core";
import type { SessionConfigOption } from "@linkshell/wire";

export {
  resolveSlashExecution,
  sideCommandName,
  type SlashCommandAction,
  type SlashCommandSpec,
  type SlashResolution,
};

export interface Command {
  name: string;
  description: string;
  hint?: string;
  aliases?: readonly string[];
  source?: SlashCommandSpec["source"];
  action?: SlashCommandAction;
  optionId?: string;
}

/** A command token at the start of a draft, including mobile IME punctuation. */
export function commandQuery(text: string): string | undefined {
  return extractSlashQuery(text) ?? undefined;
}

export function parseCommand(text: string): { name: string; args: string } | undefined {
  const parsed = parseSlashCommand(text);
  return parsed ? { name: parsed.name, args: parsed.args } : undefined;
}

export function normalizeCommandText(text: string): string {
  return normalizeSlashText(text);
}

/** Local controls supplement the native list; native prompt commands stay intact. `side`: the agent has a side conversation. */
export function sessionCommands(
  agent: string,
  commands: readonly Command[],
  config: readonly SessionConfigOption[],
  side = false,
  locale: Locale = "zh",
): SlashCommandSpec[] {
  return buildSlashCommands({
    agent,
    advertised: commands,
    config,
    capabilities: { side },
    locale,
  });
}

function normalizeToSpecs(commands: readonly Command[], locale: Locale): SlashCommandSpec[] {
  if (commands.length === 0) return [];
  if (commands.every((command): command is SlashCommandSpec => command.source !== undefined)) {
    return [...commands];
  }
  const inputByName = new Map<string, Command>();
  for (const command of commands) {
    const clean = command.name.replace(/^\/+/, "").trim().toLowerCase();
    if (clean && !inputByName.has(clean)) inputByName.set(clean, command);
  }
  const built = buildSlashCommands({ agent: "", advertised: commands, locale });
  const result: SlashCommandSpec[] = [];
  for (const spec of built) {
    const key = spec.name.toLowerCase();
    const original = inputByName.get(key);
    if (!original) continue;
    // Preserve any custom action/optionId/aliases passed on a standalone command list.
    result.push({
      ...spec,
      description: spec.description.trim(),
      ...(original.aliases ? { aliases: original.aliases } : {}),
      ...(original.action !== undefined ? { action: original.action } : { action: undefined }),
      ...(original.optionId !== undefined ? { optionId: original.optionId } : { optionId: undefined }),
    });
  }
  return result;
}

/** The commands to offer: pinned built-ins, then the rest as the agent sent them. */
export function offeredCommands(commands: readonly Command[], locale: Locale = "zh"): Command[] {
  return normalizeToSpecs(commands, locale);
}

/** One line on what a command does: the agent's own, or ours for a pinned one it describes in English (or not at all). */
export function commandDetail(command: Command, locale: Locale = "zh"): string {
  if (command.source !== undefined) return command.description.trim();
  const normalized = normalizeToSpecs([command], locale)[0];
  return (normalized?.description ?? command.description).trim();
}

/**
 * Commands whose name (or what they do) has `query` in it: names that start
 * with it first, then names that contain it, then matches in the detail.
 */
export function matchCommands(commands: readonly Command[], query: string, locale: Locale = "zh"): Command[] {
  const specs = normalizeToSpecs(commands, locale);
  return matchSlashCommands(specs, query);
}
