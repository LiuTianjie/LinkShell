import { TURN_MODES, type TurnMode } from "@linkshell/wire";
import type { Locale } from "./i18n.js";
import type { SessionView, TimelineItem } from "./timeline.js";
import { userMessageText } from "./user-message.js";

/**
 * The way the agent was asked to work a turn (`ls_turn.mode`): Antigravity's Boost, Swarm and
 * Teamwork, plan mode, a goal. A mode belongs to its turn and ends with it.
 */

const LABELS: Record<TurnMode, Record<Locale, string>> = {
  // Boost, Swarm and Teamwork are product names; the Chinese is the product's own wording.
  boost: { zh: "深度思考", en: "Boost", ja: "Boost" },
  swarm: { zh: "Swarm 编队", en: "Swarm", ja: "Swarm" },
  teamwork: { zh: "协作团队", en: "Teamwork", ja: "Teamwork" },
  plan: { zh: "计划模式", en: "Plan Mode", ja: "プランモード" },
  goal: { zh: "目标", en: "Goal", ja: "ゴール" },
};

/** Only modes this app knows are shown: a newer host's mode is shown as nothing rather than a raw name. */
export function knownTurnMode(mode: unknown): TurnMode | undefined {
  return typeof mode === "string" && (TURN_MODES as readonly string[]).includes(mode) ? (mode as TurnMode) : undefined;
}

export function turnModeLabel(mode: TurnMode, locale: Locale = "zh"): string {
  return LABELS[mode][locale];
}

/** Logs written before hosts reported the mode: the command the person started the turn with says it. */
export function modeFromPrompt(text: string): TurnMode | undefined {
  const command = /^\s*\/(boost|swarm|teamwork(?:-preview)?)(?=\s|$)/i.exec(text)?.[1]?.toLowerCase();
  if (!command) return undefined;
  return command.startsWith("teamwork") ? "teamwork" : (command as TurnMode);
}

/** The mode of the turn a person's message started, reported or read from its command. */
export function turnModeOf(view: Pick<SessionView, "turnModes"> | undefined, item: TimelineItem): TurnMode | undefined {
  if (item.kind !== "user") return undefined;
  return knownTurnMode(view?.turnModes?.[item.id]) ?? modeFromPrompt(userMessageText(item.blocks));
}

/** The running turn's mode, for the live row, the composer and the header; nothing once it ends. */
export function liveTurnMode(view: Pick<SessionView, "turnActive" | "turnMode" | "turnModes" | "items" | "turnBreaks"> | undefined): TurnMode | undefined {
  if (!view?.turnActive) return undefined;
  const reported = knownTurnMode(view.turnMode);
  if (reported) return reported;
  // The message that started the running turn: the first one since the last turn ended (a message
  // sent while the agent works doesn't start a turn).
  const ended = view.turnBreaks?.at(-1);
  let first: TimelineItem | undefined;
  for (let at = view.items.length - 1; at >= 0; at -= 1) {
    const item = view.items[at]!;
    if (item.id === ended) break;
    if (item.kind === "user" && !item.pending && !item.failed) first = item;
  }
  return first ? turnModeOf(view, first) : undefined;
}
