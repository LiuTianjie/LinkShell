import { foldTurnTimeline, isHiddenItem, isMarker, type Step, type TimelineItem } from "@linkshell/client-core";
import { clockTime } from "./format";

export type { Step };

export type Row =
  | { type: "item"; key: string; item: TimelineItem; gap: number; /** The agent's reply that ends its turn. */ last?: boolean; /** A step or intermediate message of an opened fold: drawn inside it. */ nested?: boolean }
  | { type: "steps"; key: string; steps: Step[]; open: boolean; gap: number; /** A step run inside an opened finished-turn work block. */ nested?: boolean }
  | { type: "work"; key: string; items: TimelineItem[]; steps: Step[]; durationMs?: number; open: boolean; gap: number }
  | { type: "time"; key: string; label: string };

export interface BuildRowsOptions {
  agent?: string;
  turnBreaks?: readonly string[];
  turnDurations?: Readonly<Record<string, number>>;
}

const TIME_GAP = 15 * 60_000;

export function visible(item: TimelineItem): boolean {
  // Thinking shows in the live row while it lasts, not as a row; the plan card shows what its calls changed.
  if (isHiddenItem(item)) return false;
  if (item.kind === "agent") return item.text.trim().length > 0 || !!item.attachments?.length;
  if (item.kind === "turn-end") return item.stopReason !== "end_turn";
  return true;
}

type Rhythm = TimelineItem["kind"] | "card";

/** Sub-agent cards and markers space like cards, not like one-line tool rows; a thought is a step like a tool call. */
function rhythmOf(item: TimelineItem): Rhythm {
  if (item.kind === "thought") return "tool";
  if (item.kind === "tool" && isMarker(item)) return "card";
  return item.kind === "tool" && item.detail?.type === "subagent" && item.detail.action === "spawn" ? "card" : item.kind;
}

/** Vertical rhythm: tool lines stack tightly, a new user turn gets air. */
function gapBetween(previous: Rhythm | undefined, next: Rhythm): number {
  if (!previous) return 8;
  if (next === "user") return 22;
  if (next === "card" || previous === "card") return 12;
  if (previous === "user") return 16;
  if (next === "tool" && previous === "tool") return 2;
  if (next === "tool" || previous === "tool") return 10;
  if (next === "permission-result" || previous === "permission-result") return 6;
  return 12;
}

/**
 * `seams`: items that were first in the list when a page of history went in
 * above them. Rows don't reach across one (a folded run of steps or turn work
 * would take a new key, a time label would go), so the rows the user is looking
 * at there stay the same rows and the list can hold them in place.
 */
export function buildRows(
  all: TimelineItem[],
  now: number,
  open: ReadonlySet<string>,
  seams: ReadonlySet<string>,
  turnActive: boolean,
  options?: BuildRowsOptions,
): Row[] {
  const folded = foldTurnTimeline(all, open, {
    agent: options?.agent,
    turnBreaks: options?.turnBreaks,
    turnDurations: options?.turnDurations,
    turnActive,
    seams,
  });
  const rows: Row[] = [];
  // The latest top-level reply of the turn being read: it gets the reply actions when the turn ends.
  let reply: Extract<Row, { type: "item" }> | undefined;
  const endTurn = () => {
    if (reply) reply.last = true;
    reply = undefined;
  };
  let previousKind: Rhythm | undefined;
  let previousTs = 0;

  for (const entry of folded) {
    if (entry.type === "work") {
      rows.push({
        type: "work",
        key: entry.key,
        items: entry.items,
        steps: entry.steps,
        ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
        open: open.has(entry.key),
        gap: gapBetween(previousKind, "tool"),
      });
      previousKind = "tool";
      previousTs = entry.items[entry.items.length - 1]!.ts;
      continue;
    }
    if (entry.type === "steps") {
      rows.push({
        type: "steps",
        key: entry.key,
        steps: entry.steps,
        open: open.has(entry.key),
        gap: gapBetween(previousKind, "tool"),
        ...(entry.nested ? { nested: true } : {}),
      });
      previousKind = "tool";
      previousTs = entry.steps[entry.steps.length - 1]!.ts;
      continue;
    }
    const item = entry.item;
    if (!entry.nested && item.kind === "user" && (seams.has(item.id) || item.ts - previousTs > TIME_GAP)) {
      rows.push({ type: "time", key: `time-${item.id}`, label: clockTime(item.ts, now) });
      previousKind = undefined;
    }
    const rhythm = rhythmOf(item);
    const row: Extract<Row, { type: "item" }> = {
      type: "item",
      key: item.id,
      item,
      gap: gapBetween(previousKind, rhythm),
      ...(entry.nested ? { nested: true } : {}),
    };
    rows.push(row);
    if (item.kind === "user") endTurn();
    else if (item.kind === "agent" && !entry.nested) reply = row;
    previousKind = rhythm;
    previousTs = item.ts;
  }
  if (!turnActive) endTurn();
  return rows;
}
