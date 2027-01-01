import {
  unchangedTimelinePrefix,
  cardsAtTurnEnd,
  foldTurnTimeline,
  isHiddenItem,
  isMarker,
  openWrapUp,
  transcriptAdapter,
  type TranscriptMode,
  type Step,
  type TimelineItem,
  type WorkflowRecords,
} from "@linkshell/client-core";
import type { SubagentInfo } from "@linkshell/wire";
import { clockTime } from "./format";
import { sessionTimelineItems } from "./workflows";

export type { Step };

export type Row =
  | { type: "item"; key: string; item: TimelineItem; gap: number; /** The agent's reply that ends its turn. */ last?: boolean; /** A step or intermediate message of an opened fold: drawn inside it. */ nested?: boolean }
  | { type: "steps"; key: string; steps: Step[]; open: boolean; gap: number; /** A step run inside an opened finished-turn work block. */ nested?: boolean }
  | { type: "work"; key: string; items: TimelineItem[]; steps: Step[]; durationMs?: number; open: boolean; gap: number }
  | { type: "time"; key: string; label: string };

interface BuildRowsOptions {
  agent?: string;
  mode?: TranscriptMode;
  turnBreaks?: readonly string[];
  turnDurations?: Readonly<Record<string, number>>;
}

const TIME_GAP = 15 * 60_000;

export function visible(item: TimelineItem, adapter = transcriptAdapter()): boolean {
  if (isHiddenItem(item, adapter)) return false;
  if (item.kind === "agent") return item.text.trim().length > 0 || !!item.attachments?.length || !!item.questions?.length;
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
    mode: options?.mode,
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

export interface RowBuildCache {
  items: TimelineItem[];
  open: ReadonlySet<string>;
  seamsSize: number;
  turnActive: boolean;
  agent?: string;
  mode?: TranscriptMode;
  turnBreaks?: readonly string[];
  turnDurations?: Readonly<Record<string, number>>;
  rows: Row[];
}

/**
 * Streaming fast path for `buildRows`: when a 50ms streaming chunk only updates
 * the tail `agent` or hidden `thought` item without changing folding inputs,
 * skip full `foldTurnTimeline` recomputation and keep all earlier Row refs identical.
 */
export function buildRowsCached(
  prev: RowBuildCache | null,
  all: TimelineItem[],
  now: number,
  open: ReadonlySet<string>,
  seams: ReadonlySet<string>,
  turnActive: boolean,
  options?: BuildRowsOptions,
): RowBuildCache {
  if (
    prev &&
    prev.open === open &&
    prev.seamsSize === seams.size &&
    prev.turnActive === turnActive &&
    prev.agent === options?.agent &&
    prev.mode === options?.mode &&
    prev.turnBreaks === options?.turnBreaks &&
    prev.turnDurations === options?.turnDurations
  ) {
    if (prev.items === all) return prev;
    const len = all.length;
    if (len > 0 && len === prev.items.length) {
      const prevTail = prev.items[len - 1]!;
      const nextTail = all[len - 1]!;
      const isThoughtChunk =
        prevTail.kind === "thought" &&
        nextTail.kind === "thought" &&
        prevTail.id === nextTail.id &&
        prevTail.ts === nextTail.ts &&
        !transcriptAdapter(options?.agent, options?.mode).showThinking;
      const prevLastRow = prev.rows[prev.rows.length - 1];
      const isVisibleThought =
        prevTail.kind === "thought" && nextTail.kind === "thought" &&
        prevTail.id === nextTail.id && prevTail.ts === nextTail.ts &&
        Boolean(nextTail.text.trim()) && prevLastRow?.type === "item" && prevLastRow.item === prevTail;
      const isAgentChunk =
        prevTail.kind === "agent" &&
        nextTail.kind === "agent" &&
        prevTail.id === nextTail.id &&
        prevTail.ts === nextTail.ts &&
        prevTail.streaming === nextTail.streaming &&
        prevTail.phase === nextTail.phase &&
        prevTail.proposedPlan === nextTail.proposedPlan &&
        visible(prevTail) &&
        visible(nextTail) &&
        prevLastRow?.type === "item" &&
        !prevLastRow.nested &&
        prevLastRow.item === prevTail;

      if (isThoughtChunk || isAgentChunk || isVisibleThought) {
        if (unchangedTimelinePrefix(prev.items, all, len - 1)) {
          if (isThoughtChunk) {
            return { ...prev, items: all };
          }
          if ((isAgentChunk || isVisibleThought) && prevLastRow?.type === "item") {
            const nextRows = prev.rows.slice();
            nextRows[nextRows.length - 1] = { ...prevLastRow, item: nextTail };
            return { ...prev, items: all, rows: nextRows };
          }
        }
      }
    }
  }
  const rows = buildRows(all, now, open, seams, turnActive, options);
  // Folding may change a whole turn. Still share unrelated rows with the
  // previous list, including folded runs whose underlying items did not move.
  if (prev) {
    const same = (a: readonly unknown[], b: readonly unknown[]) =>
      a.length === b.length && a.every((value, i) => value === b[i]);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const old = prev.rows[i];
      if (!old || old.key !== row.key || old.type !== row.type) continue;
      if (row.type === "time" || old.type === "time") {
        if (row.type === "time" && old.type === "time" && old.label === row.label) rows[i] = old;
        continue;
      }
      if (row.gap !== old.gap) continue;
      if (row.type === "item" && old.type === "item" && row.item === old.item &&
          row.last === old.last && row.nested === old.nested) rows[i] = old;
      if (row.type === "steps" && old.type === "steps" && row.open === old.open &&
          row.nested === old.nested && same(row.steps, old.steps)) rows[i] = old;
      if (row.type === "work" && old.type === "work" && row.open === old.open &&
          row.durationMs === old.durationMs && same(row.items, old.items) && same(row.steps, old.steps)) rows[i] = old;
    }
  }
  return {
    items: all,
    open,
    seamsSize: seams.size,
    turnActive,
    agent: options?.agent,
    mode: options?.mode,
    turnBreaks: options?.turnBreaks,
    turnDurations: options?.turnDurations,
    rows,
  };
}

export interface SessionDerivedCache {
  items: TimelineItem[];
  turnBreaks?: readonly string[];
  workflows?: WorkflowRecords;
  subagents?: SubagentInfo[];
  timelineItems: TimelineItem[];
  answeredUserSig: string;
  openBox: string | undefined;
  changeCount: number;
  started: boolean;
}

function countDiffChanges(items: readonly TimelineItem[]): number {
  const paths = new Set<string>();
  for (const item of items) {
    if (item.kind !== "tool" || item.status === "failed" || item.approvalClosed) continue;
    for (const entry of item.content) {
      if (entry.type === "diff") paths.add(entry.path);
      else if (entry.type === "patch") paths.add(entry.movePath ?? entry.path);
    }
  }
  return paths.size;
}

function computeAnsweredUserSig(items: readonly TimelineItem[]): string {
  let sig = "";
  for (const item of items) {
    if (item.kind === "user" && !item.failed && !item.pending) {
      sig += `${item.id}:${item.blocks.length};`;
    }
  }
  return sig;
}

function hasStartedItems(items: readonly TimelineItem[]): boolean {
  return items.some(
    (item) =>
      item.kind === "user" ||
      item.kind === "agent" ||
      item.kind === "tool" ||
      item.kind === "thought" ||
      item.kind === "plan" ||
      item.kind === "error" ||
      item.kind === "turn-end" ||
      item.kind === "permission-result",
  );
}

/**
 * Derives `SessionContent`'s timeline projections with an O(1) tail-swap fast path
 * for streaming `agent`/`thought` chunks so long sessions avoid 5+ full-history O(N)
 * scans on every 50ms streaming tick.
 */
export function deriveSessionItemsCached(
  prev: SessionDerivedCache | null,
  items: TimelineItem[],
  turnBreaks: readonly string[] | undefined,
  workflows: WorkflowRecords | undefined,
  subagents: SubagentInfo[] | undefined,
): SessionDerivedCache {
  if (
    prev &&
    prev.turnBreaks === turnBreaks &&
    prev.workflows === workflows &&
    prev.subagents === subagents
  ) {
    if (prev.items === items) return prev;
    const len = items.length;
    if (len > 0 && len === prev.items.length) {
      const prevTail = prev.items[len - 1]!;
      const nextTail = items[len - 1]!;
      if (
        (prevTail.kind === "agent" || prevTail.kind === "thought") &&
        nextTail.kind === prevTail.kind &&
        nextTail.id === prevTail.id
      ) {
        if (unchangedTimelinePrefix(prev.items, items, len - 1)) {
          if (prev.timelineItems === prev.items) return { ...prev, items, timelineItems: items };
          let tailOutIdx = -1;
          for (let i = prev.timelineItems.length - 1; i >= 0; i -= 1) {
            if (prev.timelineItems[i] === prevTail) {
              tailOutIdx = i;
              break;
            }
          }
          if (tailOutIdx >= 0) {
            const nextTimelineItems = prev.timelineItems.slice();
            nextTimelineItems[tailOutIdx] = nextTail;
            return {
              ...prev,
              items,
              timelineItems: nextTimelineItems,
            };
          }
        }
      }
    }
  }
  return {
    items,
    turnBreaks,
    workflows,
    subagents,
    timelineItems: sessionTimelineItems(cardsAtTurnEnd(items, turnBreaks), workflows, subagents),
    answeredUserSig: computeAnsweredUserSig(items),
    openBox: openWrapUp(items),
    changeCount: countDiffChanges(items),
    started: hasStartedItems(items),
  };
}
