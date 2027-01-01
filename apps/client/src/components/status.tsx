import { sessionDisplayState, sessionStateMarked, sessionStateTone, type SessionStateTone } from "@linkshell/client-core";
import type { SessionSummary } from "@linkshell/wire";
import { ActivityIndicator, View, type ColorValue } from "react-native";
import { colors } from "@/theme/colors";

/** A session's or a link's state as a plain 8 pt dot; the colour says it all, so it never pulses. */
export function StatusDot({ color = colors.running }: { color?: ColorValue }) {
  return <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />;
}

type LinkHealth = "online" | "connecting" | "error" | "offline";

/**
 * A computer's or a service's connection, a scale of its own beside session
 * states: online is the one good news a green dot carries; connecting is a
 * spinner (next to `secondaryLabel` text), never a coloured dot.
 */
export function LinkDot({ health }: { health: LinkHealth }) {
  if (health === "connecting") {
    return <ActivityIndicator size="small" color={colors.secondaryLabel} style={{ width: 12, height: 12, transform: [{ scale: 0.6 }] }} />;
  }
  return <StatusDot color={health === "online" ? colors.ok : health === "error" ? colors.danger : colors.tertiaryLabel} />;
}

/** Idle and done are the normal resting state: grey, never green. */
function toneColor(tone: SessionStateTone): ColorValue {
  switch (tone) {
    case "running":
      return colors.running;
    case "waiting":
      return colors.waiting;
    case "danger":
      return colors.danger;
    default:
      return colors.tertiaryLabel;
  }
}

/**
 * A session's dot by the rule the desktop uses too (client-core `sessionDisplayState`): a question
 * or an approval waits on the person even while the agent keeps running; offline and unconfirmed
 * are grey; idle gets no dot (`marked` false).
 */
export function sessionDot(session: SessionSummary, reachable = true): { marked: boolean; color: ColorValue } {
  const state = sessionDisplayState(session, { reachable });
  return { marked: sessionStateMarked(state), color: toneColor(sessionStateTone(state)) };
}
