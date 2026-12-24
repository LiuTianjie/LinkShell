import type { SessionView, TimelineItem } from "./timeline.js";
import { headingOf, isHiddenTool, runningText } from "./tool-labels.js";
import { isMarker } from "./steps.js";
import { t, type Locale } from "./i18n.js";

/**
 * The live row under a running turn, as the Claude desktop app has it: what the agent is doing
 * right now (the call it runs, "思考中…", or that it waits for the person), and how long the turn
 * has taken so far.
 */
export interface LiveActivity {
  label: string;
  /** The agent waits for the person (a permission or a question). */
  waiting: boolean;
  /** What it waits for is an answer, not an approval: "等你回答" rather than "等你确认". */
  question?: boolean;
  /** When the turn started, when the view knows. */
  startedAt?: number;
  /**
   * Which timeline row the label comes from: the running call, an untitled thought, the reply
   * being written. Where that row already shows itself as live, repeating the label under the
   * turn reads as two things running.
   */
  echo?: "tool" | "thought" | "reply";
}

/** Elapsed time is shown from this on: a turn that just began needs no clock. */
export const ELAPSED_FROM = 2000;

/** A thought's own title (Codex starts its reasoning summaries with one in bold). */
export function thoughtTitle(text: string): string | undefined {
  const title = headingOf(text);
  return title && title.length <= 80 ? title : undefined;
}

type ToolItem = Extract<TimelineItem, { kind: "tool" }>;

function running(item: TimelineItem): ToolItem | undefined {
  return item.kind === "tool" && (item.status === "in_progress" || item.status === "pending") && !isHiddenTool(item) && !isMarker(item) ? item : undefined;
}

export function liveActivity(view: Pick<SessionView, "items" | "permissions" | "turnStartedAt" | "turnBreaks">, locale: Locale = "zh"): LiveActivity {
  const startedAt = view.turnStartedAt;
  if (view.permissions.length) {
    // Questions are asked through the same request; every one of them asking makes it a question.
    const question = view.permissions.every((permission) => Boolean(permission.questions?.length));
    return { label: t(locale, question ? "session.waitingQuestion" : "session.waitingApproval"), waiting: true, startedAt, ...(question ? { question } : {}) };
  }
  const items = view.items;
  // The running turn's items: back to where the last one ended. A message sent while the agent
  // works is part of the turn, not its start.
  const ended = view.turnBreaks?.at(-1);
  const inTurn = (item: TimelineItem) => item.id !== ended;
  for (let at = items.length - 1; at >= 0 && inTurn(items[at]!); at--) {
    const item = items[at]!;
    if (item.kind === "user") continue;
    if (item.kind === "thought") {
      if (!item.streaming) break;
      const title = thoughtTitle(item.text);
      return { label: title ?? t(locale, "session.thinking"), waiting: false, startedAt, ...(title ? {} : { echo: "thought" as const }) };
    }
    if (item.kind === "agent") {
      if (item.streaming) return { label: t(locale, "session.responding"), waiting: false, startedAt, echo: "reply" };
      break;
    }
    const call = running(item);
    if (call) return { label: runningText(call, locale), waiting: false, startedAt, echo: "tool" };
    // Calls the agent made together finish one by one: one still running is what it waits for.
    if (item.kind === "tool") {
      for (let back = at - 1; back >= 0 && inTurn(items[back]!); back--) {
        const earlier = running(items[back]!);
        if (earlier) return { label: runningText(earlier, locale), waiting: false, startedAt, echo: "tool" };
      }
      break;
    }
  }
  return { label: t(locale, "session.thinking"), waiting: false, startedAt };
}
