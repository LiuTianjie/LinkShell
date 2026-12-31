import {
  memo,
  createContext,
  useContext,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useStore } from "zustand";
import { TranscriptWidgetView } from "./TranscriptWidgetView";
import {
  ELAPSED_FROM,
  cardsAtTurnEnd,
  cleanAgentHeartbeatText,
  compactionLabel,
  describeFailures,
  describeSteps,
  describeTurnWork,
  emptyView,
  exitNote,
  foldTurnTimeline,
  transcriptAdapter,
  transcriptCopy,
  transcriptDocumentBase,
  documentSections,
  sectionQuote,
  transcriptTool,
  mcpTranscriptWidget,
  transcriptParts,
  widgetCopy,
  isImageResource,
  isQuietTool,
  liveActivity,
  liveTurnMode,
  openWrapUp,
  permissionOutcomeOf,
  presentError,
  proposedPlan,
  questionReplies,
  reconnectLabel,
  reconnectOf,
  startedSession,
  subagentDisplay,
  subagentStatus,
  tallySteps,
  toolAction,
  toolCommand,
  toolLabel,
  toolLabelParts,
  toolOutcome,
  toolOutput,
  toolPath,
  turnModeLabel,
  turnModeOf,
  unchangedTimelinePrefix,
  userEventLabel,
  userMessageText,
  userMessageView,
  wrapUpOf,
  type SessionView,
  type Step,
  type SubagentPhase,
  type TimelineItem,
  type ToolItem,
  type TurnTimelineRow,
  type WorkflowRecords,
} from "@linkshell/client-core";
import { RpcError, type AppErrorCode, type ContentBlock, type SessionSummary, type SubagentInfo } from "@linkshell/wire";
import {
  openExternalUrl,
  requestComposerFocus,
  TIMELINE_JUMP_BOTTOM_EVENT,
  TIMELINE_PAGE_SCROLL_EVENT,
} from "@/bridge";
import {
  changeStat,
  composerDrafts,
  draftKeyFor,
  reportDesktopError,
  routerStore,
  sessionTitle,
  useI18n,
  useT,
  type Connection,
  type Locale,
} from "@/core";
import { useWindowVisible } from "@/core/window-visibility";
import { DesktopIcon, SubagentGlyph, type DesktopIconName } from "@/icons";
import {
  Badge,
  Button,
  CollapsibleLog,
  CopyButton,
  ErrorBoundary,
  IconButton,
  Skeleton,
  StatusDot,
  Tooltip,
} from "@/primitives";
import { ApprovalCard, AsyncQuestionsBar, OptionPreview } from "./ApprovalQuestionCards";
import { parseSentSlashCommand, slashTagIcon } from "./ComposerBox";
import { composerQuotes } from "./composer-quotes";
import { DiffBlock, DiffStatBadge } from "./DiffBlock";
import { CopyImageButton, ImageLightboxDialog } from "./ImageLightboxDialog";
import { MarkdownView, desktopHostImageCache } from "./MarkdownView";
import {
  inspectorScopeKey,
  inspectorTabsStore,
  openSubagentInInspector,
} from "../inspector";
import { SelectionActions } from "./SelectionActions";
import {
  applySessionHighlights,
  clearSessionHighlights,
  scrollHighlightRangeIntoView,
  supportsCustomHighlights,
} from "./session-search";
import {
  basenameOfPath,
  describeActionError,
  desktopTimelineItems,
  formatExactTimestamp,
  formatFileTargetTooltip,
  formatTimelineClock,
  openFileInInspector,
  reportOnFailure,
  resolveFileHrefTarget,
  sessionKeyOf,
  sessionUiStore,
  summarizeSubagentActivity,
  timelineItemHasCodeBlock,
  timelineItemMatchesQuery,
  useClientSelector,
  useSessionCopy,
  useSessionUi,
  useTransientActionError,
} from "./session-helpers";
import "./TimelineView.css";

/** Keeps one malformed entry from taking the whole conversation down with it. Sits inside the
 * `data-entry-key` element, so the fallback is measured like any other row. Reset on the item's
 * identity: the next streamed version of the item gets another chance to render. */
function TimelineEntryBoundary({ resetKey, children }: { resetKey: unknown; children: ReactNode }) {
  const copy = useSessionCopy();
  return (
    <ErrorBoundary
      source="timeline-entry"
      variant="inline"
      resetKeys={[resetKey]}
      fallbackTitle={copy.entryRenderFailed}
    >
      {children}
    </ErrorBoundary>
  );
}

function formatDurationMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return `${mins}m ${String(secs).padStart(2, "0")}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

export interface TimelineViewProps {
  connection: Connection;
  session: SessionSummary;
  /** Optional explicit view override (primarily for tests); normally subscribed directly inside TimelineView. */
  view?: SessionView;
  systemNote?: string;
}

// scrollTop is fractional; scrollHeight and clientHeight are rounded CSS pixels.
const END_EPSILON_PX = 1;
/** Prefetch earlier history ahead of the reader so remote scrolling over gateway rarely hits the top wall. */
const EARLIER_PREFETCH_MIN_PX = 800;
/** While pinned to the bottom on open, auto-fill when the top edge is nearly visible (e.g. folded turns). */
const EARLIER_FOLLOW_FILL_PX = 120;
/** Cap consecutive bottom-following auto-fills so invisible subagent pages don't fetch endlessly before scrollback. */
const MAX_FOLLOW_AUTO_FILL_PAGES = 4;
/** Cooldown before an explicit upward wheel/key at the very top retries a stalled history fetch. */
const STALLED_RETRY_COOLDOWN_MS = 1500;
/** Show a quiet centered clock divider when consecutive turns are more than 15 minutes apart. */
const TIME_GAP_MS = 15 * 60_000;
/** Consecutive subagent groups larger than this collapse excess rows with a 1-click expand toggle. */
const MAX_VISIBLE_SUBAGENTS_COLLAPSED = 5;
/** Cap initial inline tool stdout lines so giant build logs never freeze timeline layout. */
const MAX_INLINE_OUTPUT_LINES = 120;
const MAX_INLINE_OUTPUT_CHARS = 24_000;
/** Synchronous measure → re-window passes allowed before paint; a healthy scroll needs two or three. */
const SETTLE_PASSES_PER_FRAME = 8;

/** Windowed virtualization bounds: keep DOM & React Fibers O(viewport) on 1,000+ turn sessions. */
const VIRTUALIZE_MIN_ENTRIES = 48;
const VIRTUALIZE_OVERSCAN_PX = 1200;
const VIRTUALIZE_TAIL_PIN = 10;
const VIRTUALIZE_GAP_PX = 8;
/** Only recompute O(n) virtualizer offsets during tail streaming after a meaningful height step. */
const TAIL_HEIGHT_REWINDOW_STEP_PX = 256;

interface TimelineScrollMemory {
  follow: boolean;
  anchorEntryKey: string | null;
  viewportOffset: number;
  scrollTop: number;
  heights: Map<string, number>;
}

const TIMELINE_SCROLL_MEMORY_MAX = 24;
const timelineScrollMemory = new Map<string, TimelineScrollMemory>();

function readTimelineScrollMemory(key: string): TimelineScrollMemory | undefined {
  const hit = timelineScrollMemory.get(key);
  if (!hit) return undefined;
  timelineScrollMemory.delete(key);
  timelineScrollMemory.set(key, hit);
  return hit;
}

function writeTimelineScrollMemory(key: string, value: TimelineScrollMemory): void {
  timelineScrollMemory.delete(key);
  timelineScrollMemory.set(key, value);
  while (timelineScrollMemory.size > TIMELINE_SCROLL_MEMORY_MAX) {
    const oldest = timelineScrollMemory.keys().next().value;
    if (oldest === undefined) break;
    timelineScrollMemory.delete(oldest);
  }
}

function initialViewportHeight(): number {
  if (typeof window !== "undefined" && window.innerHeight > 0) {
    return window.innerHeight;
  }
  return 800;
}

function timelinePrefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function isSubagentSpawnItem(item: TimelineItem): item is ToolItem {
  return (
    item.kind === "tool" &&
    item.detail?.type === "subagent" &&
    item.detail.action === "spawn"
  );
}

function rowKindOf(item: TimelineItem): string {
  if (item.kind === "user") return "user";
  if (item.kind === "agent") return "agent";
  if (item.kind === "thought") return "tool";
  if (item.kind === "permission-result" || item.kind === "driver" || item.kind === "turn-end") {
    return "meta";
  }
  if (item.kind === "plan" || item.kind === "notice" || item.kind === "error") {
    return "card";
  }
  const action = toolAction(item);
  if (action === "compaction" || action === "chapter") return "divider";
  if (action === "wrap_up" || action === "start_session") return "card";
  if (isSubagentSpawnItem(item)) return "subagent";
  return "tool";
}

/** The phone reads the same rule (`subagentStatus`); the host's record is already in `detail.state`. */
function subagentStatusOf(item: ToolItem): {
  state: SubagentPhase;
  isRunning: boolean;
  isFailed: boolean;
} {
  const status = subagentStatus(item);
  return { state: status.phase, isRunning: status.live, isFailed: status.phase === "failed" };
}

function earlierPrefetchThreshold(
  scroller: HTMLDivElement,
  following: boolean,
  aggressive = false,
): number {
  if (following) return EARLIER_FOLLOW_FILL_PX;
  if (aggressive) return Math.max(EARLIER_PREFETCH_MIN_PX, Math.round(scroller.clientHeight * 2));
  return Math.max(400, scroller.clientHeight);
}

/** Find a real visible row. A virtual spacer (including one before the live status row)
 * changes size when scrolling; anchoring to it would feed that size change back into the scroll. */
function firstVisibleRow(track: HTMLElement, viewTop: number, viewBottom: number): HTMLElement | null {
  const rows = track.children;
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid]!.getBoundingClientRect().bottom <= viewTop) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < rows.length; i++) {
    const row = rows[i] as HTMLElement;
    if (viewBottom > viewTop && row.getBoundingClientRect().top >= viewBottom) break;
    if (row.dataset.entryKey) return row;
  }
  return null;
}

type DisplayEntry =
  | { kind: "time"; key: string; label: string; ts: number }
  | { kind: "row"; row: TurnTimelineRow; index: number }
  | { kind: "nested-group"; key: string; rows: { row: TurnTimelineRow; index: number }[] }
  | { kind: "subagent-group"; key: string; items: ToolItem[]; lastIndex: number };

function displayEntryKey(entry: DisplayEntry): string {
  if (entry.kind === "row") {
    return entry.row.type === "item" ? entry.row.item.id : entry.row.key;
  }
  return entry.key;
}

function estimateDisplayEntryHeight(entry: DisplayEntry): number {
  if (entry.kind === "time") return 30;
  if (entry.kind === "subagent-group") {
    const shown = Math.min(entry.items.length, MAX_VISIBLE_SUBAGENTS_COLLAPSED);
    return shown * 46 + (entry.items.length > MAX_VISIBLE_SUBAGENTS_COLLAPSED ? 64 : 4);
  }
  if (entry.kind === "nested-group") {
    return Math.max(44, entry.rows.length * 40);
  }
  if (entry.row.type === "work" || entry.row.type === "steps") return 34;
  switch (entry.row.item.kind) {
    case "user":
      return 88;
    case "agent":
      return Math.min(2400, Math.max(88, Math.round(entry.row.item.text.length * 0.5)));
    case "plan":
      return 140;
    case "error":
      return 96;
    case "notice":
      return 56;
    case "turn-end":
      return entry.row.item.stopReason === "end_turn" ? 0 : 34;
    case "tool":
      return isSubagentSpawnItem(entry.row.item) ? 54 : 34;
    default:
      return 34;
  }
}

function entryContainsItemId(entry: DisplayEntry, itemId: string): boolean {
  if (entry.kind === "time") return false;
  if (entry.kind === "subagent-group") {
    return entry.items.some((item) => item.id === itemId);
  }
  if (entry.kind === "nested-group") {
    return entry.rows.some(
      ({ row }) =>
        (row.type === "item" && row.item.id === itemId) ||
        (row.type === "steps" && row.steps.some((step) => step.id === itemId)),
    );
  }
  if (entry.row.type === "item") return entry.row.item.id === itemId;
  if (entry.row.type === "work") return entry.row.items.some((it) => it.id === itemId);
  return entry.row.steps.some((step) => step.id === itemId);
}

interface EntryIndexLookup {
  get(key: string): number | undefined;
}

function isPersonPromptItem(item: TimelineItem): boolean {
  if (item.kind !== "user" || item.agentMessages?.length) return false;
  const parsed = userMessageView(item.blocks);
  return !parsed.hidden && !parsed.event;
}

function isCardAtTurnEndCandidate(item: TimelineItem): boolean {
  return item.kind === "plan" || (item.kind === "tool" && toolAction(item) === "wrap_up");
}

function sameTurnRow(a: TurnTimelineRow, b: TurnTimelineRow): boolean {
  if (a === b) return true;
  if (a.type === "item" && b.type === "item") {
    return a.item === b.item && Boolean(a.nested) === Boolean(b.nested);
  }
  return false;
}

function sameDisplayEntry(a: DisplayEntry, b: DisplayEntry): boolean {
  if (a === b) return true;
  if (a.kind === "row" && b.kind === "row") {
    return a.index === b.index && a.row === b.row;
  }
  if (a.kind === "time" && b.kind === "time") {
    return a.key === b.key && a.ts === b.ts && a.label === b.label;
  }
  return false;
}

function buildDisplayEntriesSlice(
  rows: readonly TurnTimelineRow[],
  effectiveOpenSteps: ReadonlySet<string>,
  locale: Locale,
  yesterdayLabel: string,
  clockNow: number,
  rowIndexOffset = 0,
  initialPreviousTs = 0,
): DisplayEntry[] {
  const entries: DisplayEntry[] = [];
  let nestedGroup: { row: TurnTimelineRow; index: number }[] = [];
  let subagentGroup: { item: ToolItem; index: number }[] = [];
  let previousTs = initialPreviousTs;

  const flushNested = () => {
    if (nestedGroup.length === 0) return;
    const first = nestedGroup[0]!.row;
    const groupKey =
      first.type === "item" ? `nested-${first.item.id}` : `nested-${first.key}`;
    entries.push({ kind: "nested-group", key: groupKey, rows: nestedGroup });
    nestedGroup = [];
  };

  const flushSubagents = () => {
    if (subagentGroup.length === 0) return;
    if (subagentGroup.length === 1) {
      const only = subagentGroup[0]!;
      entries.push({ kind: "row", row: { type: "item", item: only.item }, index: only.index });
    } else {
      entries.push({
        kind: "subagent-group",
        key: `subagents-${subagentGroup[0]!.item.id}`,
        items: subagentGroup.map((entry) => entry.item),
        lastIndex: subagentGroup[subagentGroup.length - 1]!.index,
      });
    }
    subagentGroup = [];
  };

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const index = rowIndexOffset + i;
    // Single-layer tool stream (M3): when a TurnWorkRow is expanded, unpack any inner folded
    // `steps` directly into individual rows inside `.ls-timeline-nested-group` instead of
    // re-folding them behind a second StepSummaryRow click.
    if (row.type === "steps" && row.nested) {
      flushSubagents();
      if (!effectiveOpenSteps.has(row.key)) {
        for (const step of row.steps) {
          nestedGroup.push({ row: { type: "item", item: step, nested: true }, index });
        }
      }
      continue;
    }
    if ("nested" in row && row.nested) {
      flushSubagents();
      nestedGroup.push({ row, index });
      continue;
    }
    flushNested();
    if (row.type === "item" && isSubagentSpawnItem(row.item)) {
      subagentGroup.push({ item: row.item, index });
      if (row.item.ts > 0) previousTs = row.item.ts;
      continue;
    }
    flushSubagents();
    if (
      row.type === "item" &&
      row.item.kind === "user" &&
      row.item.ts > 0 &&
      previousTs > 0 &&
      row.item.ts - previousTs > TIME_GAP_MS
    ) {
      entries.push({
        kind: "time",
        key: `time-${row.item.id}`,
        ts: row.item.ts,
        label: formatTimelineClock(row.item.ts, clockNow, locale, yesterdayLabel),
      });
    }
    entries.push({ kind: "row", row, index });
    if (row.type === "item" && row.item.ts > 0) {
      previousTs = row.item.ts;
    } else if (row.type === "work") {
      const lastTs = row.items[row.items.length - 1]?.ts ?? 0;
      if (lastTs > 0) previousTs = lastTs;
    } else if (row.type === "steps") {
      const lastTs = row.steps[row.steps.length - 1]?.ts ?? 0;
      if (lastTs > 0) previousTs = lastTs;
    }
  }
  flushNested();
  flushSubagents();
  return entries;
}

function lastRowTimestamp(rows: readonly TurnTimelineRow[]): number {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (row.type === "item" && row.item.ts > 0) return row.item.ts;
    if (row.type === "work") {
      const lastTs = row.items[row.items.length - 1]?.ts ?? 0;
      if (lastTs > 0) return lastTs;
    } else if (row.type === "steps") {
      const lastTs = row.steps[row.steps.length - 1]?.ts ?? 0;
      if (lastTs > 0) return lastTs;
    }
  }
  return 0;
}

function computeEntryOffsetsInto(
  entries: readonly DisplayEntry[],
  startIdx: number,
  cache: ReadonlyMap<string, number>,
  offsets: Float64Array,
): void {
  for (let i = startIdx; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const h = cache.get(displayEntryKey(entry)) ?? estimateDisplayEntryHeight(entry);
    if (h <= 0) {
      offsets[i + 1] = offsets[i]!;
    } else {
      offsets[i + 1] = offsets[i]! + h + (offsets[i]! > 0 ? VIRTUALIZE_GAP_PX : 0);
    }
  }
}

const Transcript = createContext(transcriptAdapter());

interface TimelineTailPrefixCache {
  rawItems: TimelineItem[];
  splitRawIdx: number;
  turnBreaks: readonly string[] | undefined;
  turnDurations: Readonly<Record<string, number>> | undefined;
  turnActive: boolean;
  adapter: ReturnType<typeof transcriptAdapter>;
  seams: ReadonlySet<string>;
  openStepKeys: ReadonlySet<string>;
  workflows: WorkflowRecords | undefined;
  subagents: SubagentInfo[] | undefined;
  locale: Locale;
  yesterdayLabel: string;
  prefixOrderedItems: TimelineItem[];
  prefixRows: TurnTimelineRow[];
  prefixDisplayEntries: DisplayEntry[];
  prefixPreviousTs: number;
  prefixKeyMap: Map<string, number>;
  prefixOffsets?: Float64Array;
  prefixOffsetsHeightVersion?: number;
  lastTailOrdered?: TimelineItem[];
  lastOrderedItems?: TimelineItem[];
  lastTailRows?: TurnTimelineRow[];
  lastRows?: TurnTimelineRow[];
  lastTailDisplayEntries?: DisplayEntry[];
  lastDisplayEntries?: DisplayEntry[];
  lastTailKeys?: string[];
  lastKeyLookup?: EntryIndexLookup;
  lastOffsets?: Float64Array;
  lastOffsetsHeightVersion?: number;
}

function captureTimelinePrefixCache(
  rawItems: TimelineItem[],
  rawIndex: Record<string, number>,
  orderedItems: TimelineItem[],
  rows: TurnTimelineRow[],
  displayEntries: DisplayEntry[],
  fullKeyMap: Map<string, number>,
  params: {
    turnBreaks: readonly string[] | undefined;
    turnDurations: Readonly<Record<string, number>> | undefined;
    turnActive: boolean;
    adapter: ReturnType<typeof transcriptAdapter>;
    seams: ReadonlySet<string>;
    openStepKeys: ReadonlySet<string>;
    workflows: WorkflowRecords | undefined;
    subagents: SubagentInfo[] | undefined;
    locale: Locale;
    yesterdayLabel: string;
  },
): TimelineTailPrefixCache | null {
  if (rawItems.length < 4) return null;
  let splitRawIdx = -1;
  let sawNonUserAfter = false;
  for (let i = rawItems.length - 1; i >= 1; i -= 1) {
    const it = rawItems[i]!;
    if (it.kind !== "user") {
      sawNonUserAfter = true;
      continue;
    }
    if (sawNonUserAfter && isPersonPromptItem(it)) {
      splitRawIdx = i;
      break;
    }
  }
  if (splitRawIdx <= 0) return null;

  if (params.turnBreaks && params.turnBreaks.length > 0) {
    let maxBreakIdx = -1;
    for (const id of params.turnBreaks) {
      const idx = rawIndex[id];
      if (idx === undefined) continue;
      if (idx >= splitRawIdx) return null;
      if (idx > maxBreakIdx) maxBreakIdx = idx;
    }
    let lastClosedIdx = maxBreakIdx;
    for (let i = Math.max(0, maxBreakIdx + 1); i < splitRawIdx; i += 1) {
      if (rawItems[i]!.kind === "turn-end") lastClosedIdx = i;
    }
    if (lastClosedIdx < 0 || rawItems[lastClosedIdx]!.kind === "thought") return null;
    for (let i = lastClosedIdx + 1; i < splitRawIdx; i += 1) {
      if (isCardAtTurnEndCandidate(rawItems[i]!)) return null;
    }
  }

  const splitItem = rawItems[splitRawIdx]!;
  let splitOrderedIdx = -1;
  for (let i = orderedItems.length - 1; i >= 0; i -= 1) {
    if (orderedItems[i] === splitItem) {
      splitOrderedIdx = i;
      break;
    }
  }
  if (splitOrderedIdx <= 0) return null;
  const tailIdSet = new Set<string>();
  for (let i = splitRawIdx; i < rawItems.length; i += 1) tailIdSet.add(rawItems[i]!.id);
  for (let i = splitOrderedIdx; i < orderedItems.length; i += 1) {
    if (!tailIdSet.has(orderedItems[i]!.id)) return null;
  }

  let splitRowIdx = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const r = rows[i]!;
    if (r.type === "item" && !r.nested && r.item === splitItem) {
      splitRowIdx = i;
      break;
    }
  }
  if (splitRowIdx <= 0) return null;

  let splitEntryIdx = -1;
  for (let i = displayEntries.length - 1; i >= 0; i -= 1) {
    const e = displayEntries[i]!;
    if (e.kind === "row" && e.index === splitRowIdx) {
      splitEntryIdx = i;
      break;
    }
  }
  if (splitEntryIdx <= 0) return null;
  const precedingEntry = splitEntryIdx > 0 ? displayEntries[splitEntryIdx - 1] : undefined;
  if (precedingEntry?.kind === "time" && precedingEntry.key === `time-${splitItem.id}`) {
    splitEntryIdx -= 1;
  }
  if (splitEntryIdx <= 0) return null;

  const prefixOrderedItems = orderedItems.slice(0, splitOrderedIdx);
  const prefixRows = rows.slice(0, splitRowIdx);
  const prefixDisplayEntries = displayEntries.slice(0, splitEntryIdx);
  const prefixPreviousTs = lastRowTimestamp(prefixRows);
  const prefixKeyMap = new Map<string, number>();
  for (let i = 0; i < splitEntryIdx; i += 1) {
    prefixKeyMap.set(displayEntryKey(prefixDisplayEntries[i]!), i);
  }

  const tailOrdered = orderedItems.slice(splitOrderedIdx);
  const tailRows = rows.slice(splitRowIdx);
  const tailDisplayEntries = displayEntries.slice(splitEntryIdx);
  const tailKeys = tailDisplayEntries.map(displayEntryKey);

  return {
    rawItems,
    splitRawIdx,
    ...params,
    prefixOrderedItems,
    prefixRows,
    prefixDisplayEntries,
    prefixPreviousTs,
    prefixKeyMap,
    lastTailOrdered: tailOrdered,
    lastOrderedItems: orderedItems,
    lastTailRows: tailRows,
    lastRows: rows,
    lastTailDisplayEntries: tailDisplayEntries,
    lastDisplayEntries: displayEntries,
    lastTailKeys: tailKeys,
    lastKeyLookup: fullKeyMap,
  };
}

export function TimelineView({
  connection,
  session,
  view: passedView,
  systemNote,
}: TimelineViewProps) {
  const { locale, t } = useI18n();
  const copy = useSessionCopy();
  const computerKey = connection.computer.key;
  const sessionKey = sessionKeyOf(computerKey, session.id);
  const ui = useSessionUi(computerKey, session.id);
  const adapter = transcriptAdapter(session.agent, ui.transcriptMode);
  const rawSearchQuery = ui.searchOpen ? ui.searchQuery.trim() : "";
  const searchQuery = useDeferredValue(rawSearchQuery);
  const lowerSearchQuery = searchQuery.toLowerCase();

  const storedView = useClientSelector(
    connection,
    (s) => (passedView ? undefined : s.views[session.id]),
    undefined,
  );
  const view = useMemo(
    () => passedView ?? storedView ?? emptyView(session.id),
    [passedView, session.id, storedView],
  );

  const loadingEarlier = useClientSelector(
    connection,
    (s) => Boolean(s.loadingEarlier[session.id]),
    false,
  );
  const online = useClientSelector(connection, (s) => s.status === "online", false);
  const ready = useClientSelector(connection, (s) => Boolean(s.ready[session.id]), false);
  const subagents = useClientSelector(connection, (s) => s.subagents?.[session.id], undefined);
  const workflows = useClientSelector(connection, (s) => s.workflows?.[session.id], undefined);
  const subagentsTotal = session.subagents?.total ?? 0;
  const subagentsRunning = session.subagents?.running ?? 0;
  // A background agent's call returns at launch; only the computer's record says it still works
  // and when it ended. Refreshed when its counts move, as the phone does.
  useEffect(() => {
    if (!online || !ready || subagentsTotal === 0) return;
    void connection.store.getState().loadSubagents(session.id).catch(() => {});
  }, [connection.store, online, ready, session.id, subagentsTotal, subagentsRunning]);
  const sideSupported = useClientSelector(
    connection,
    (s) => Boolean(s.machine?.agents?.find((agent) => agent.id === session.agent)?.capabilities?.side),
    false,
  );
  const promptPhase = useClientSelector(
    connection,
    (s) => s.promptProgress?.[session.id]?.phase,
    undefined,
  );
  // Narrow derived selectors: switching Files / Terminal / Changes / Preview tabs or toggling the
  // Inspector when no subagent tab is active returns `null`/`false` and causes 0 re-renders here.
  const scopeKey = inspectorScopeKey(computerKey, session.id);
  const activeSubagentTabId = useStore(inspectorTabsStore, (s) => {
    const id = s.byScope[scopeKey]?.activeId ?? "";
    return id.startsWith("subagent:") ? id.slice("subagent:".length) : null;
  });
  const inspectorOpenForSubagent = useStore(routerStore, (s) =>
    activeSubagentTabId !== null ? s.inspectorOpen : false,
  );
  const activeSubagentId = inspectorOpenForSubagent ? activeSubagentTabId : null;

  const savedMemoryRef = useRef<TimelineScrollMemory | undefined>(undefined);
  if (savedMemoryRef.current === undefined) {
    savedMemoryRef.current = readTimelineScrollMemory(sessionKey);
  }
  const initialMemory = savedMemoryRef.current;

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  // Whether the newest message stays in view: only the person's own scrolling changes it.
  const followRef = useRef(initialMemory ? initialMemory.follow : true);
  // The scrollTop this component last wrote, so its own scroll events aren't read as the person's.
  const expectedTopRef = useRef<number | null>(null);
  // Active smooth scroll-to-bottom guard so intermediate scroll events don't detach follow mode.
  const smoothJumpRef = useRef<{ active: boolean; timer: ReturnType<typeof setTimeout> | null }>({
    active: false,
    timer: null,
  });
  // Last observed scrollTop so handleScroll can tell upward scrolling / height-shrink clamping
  // apart from intentional downward scrolling back to the bottom.
  const lastScrollTopRef = useRef(initialMemory && !initialMemory.follow ? initialMemory.scrollTop : 0);
  // Reading back, the row at the top keeps its place when anything above it changes height
  // (a page of earlier history, an image loading, steps opening). Anchored in content coordinates
  // (`contentTop = rect.top - viewTop + scrollTop`) so async ResizeObserver passes never undo
  // concurrent trackpad/wheel scrolling.
  const anchorRef = useRef<{
    node: HTMLElement;
    entryKey: string;
    contentTop: number;
    viewportOffset: number;
  } | null>(null);
  const pendingRestoreRef = useRef<{
    anchorEntryKey: string;
    viewportOffset: number;
    scrollTop: number;
  } | null>(
    initialMemory && !initialMemory.follow && initialMemory.anchorEntryKey
      ? {
          anchorEntryKey: initialMemory.anchorEntryKey,
          viewportOffset: initialMemory.viewportOffset,
          scrollTop: initialMemory.scrollTop,
        }
      : null,
  );
  const [isAtBottom, setIsAtBottom] = useState(() => followRef.current);
  const isAtBottomRef = useRef(followRef.current);
  const [hasUnseenBelow, setHasUnseenBelow] = useState(false);
  const lastSeenSeqRef = useRef(view.lastSeq);
  const pendingJumpRef = useRef<string | null>(null);
  const fetchingEarlierRef = useRef(false);
  const stalledAtRef = useRef<number | null>(null);
  const followAutoFillCountRef = useRef(0);
  const [autoLoadTick, setAutoLoadTick] = useState(0);

  const [openStepKeys, setOpenStepKeys] = useState<Set<string>>(() => new Set());
  const [seams, setSeams] = useState<ReadonlySet<string>>(() => new Set());
  const [lightboxState, setLightboxState] = useState<{
    image: { src: string; alt: string };
    gallery: { src: string; alt: string }[];
  } | null>(null);
  const clockNowRef = useRef(Date.now());
  // Ref holds top item id so `triggerLoadEarlier` / `ResizeObserver` never depend on `view.items`.
  const topItemIdRef = useRef<string | undefined>(view.items[0]?.id);
  topItemIdRef.current = view.items[0]?.id;

  // Measured height cache + windowed viewport range for O(viewport) DOM on long sessions.
  const heightCacheRef = useRef(
    initialMemory ? new Map(initialMemory.heights) : new Map<string, number>(),
  );
  const lastTailBumpedHeightRef = useRef<number>(0);
  const [heightVersion, setHeightVersion] = useState(0);
  const [viewportMetrics, setViewportMetrics] = useState<{ scrollTop: number; clientHeight: number }>(
    () => ({
      scrollTop:
        initialMemory && !initialMemory.follow ? Math.round(initialMemory.scrollTop / 64) * 64 : 0,
      clientHeight: initialViewportHeight(),
    }),
  );
  const [pinnedEntryIndex, setPinnedEntryIndex] = useState<number | null>(null);
  const [selectionAnchorIndex, setSelectionAnchorIndex] = useState<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const mountedSessionKeyRef = useRef(sessionKey);

  const markAtBottom = useCallback((value: boolean) => {
    if (value) setHasUnseenBelow(false);
    if (isAtBottomRef.current === value) return;
    isAtBottomRef.current = value;
    setIsAtBottom(value);
  }, []);

  const toggleStepRun = useCallback((key: string) => {
    setOpenStepKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const openImage = useCallback((src: string, alt: string) => {
    const gallery: { src: string; alt: string }[] = [];
    const seen = new Set<string>();
    const root = trackRef.current;
    if (root) {
      for (const el of Array.from(
        root.querySelectorAll<HTMLImageElement>("img.ls-md-image[src], img.ls-attachment-img[src]"),
      )) {
        const s = el.getAttribute("src") ?? el.src;
        if (!s || seen.has(s)) continue;
        seen.add(s);
        gallery.push({ src: s, alt: el.alt || "" });
      }
    }
    if (!seen.has(src)) {
      gallery.push({ src, alt });
    }
    setLightboxState({ image: { src, alt }, gallery });
  }, []);

  const openWrapUpId = useMemo(() => openWrapUp(view.items), [view.items]);
  const showItemQuestions = session.asyncQuestions === undefined;
  const turnActive = view.turnActive || session.state === "running";
  const waitingToolIds = useMemo(() => {
    const ids = new Set<string>();
    for (const perm of view.permissions) {
      if (perm.toolCallId) ids.add(perm.toolCallId);
    }
    return ids;
  }, [view.permissions]);
  const canSwitchModel = useMemo(
    () => view.config.some((opt) => opt.category === "model" && opt.values.length > 1),
    [view.config],
  );

  const foldOptions = useMemo(
    () => ({
      turnBreaks: view.turnBreaks,
      agent: session.agent,
      mode: ui.transcriptMode,
      turnDurations: view.turnDurations,
      turnActive,
      seams,
    }),
    [seams, session.agent, ui.transcriptMode, turnActive, view.turnBreaks, view.turnDurations],
  );

  const tailPrefixCacheRef = useRef<TimelineTailPrefixCache | null>(null);

  // Incremental O(1) tail-streaming pipeline: when 60 Hz updates only modify or append items
  // inside the active trailing turn, reuse the folded historical prefix (`prefixRows`,
  // `prefixDisplayEntries`, `prefixKeyMap`) and re-fold ONLY the active tail turn.
  const {
    orderedItems,
    effectiveOpenSteps,
    rows,
    displayEntries,
    entryIndexByKey,
    prefixEntryLen,
  } = useMemo(() => {
    const cache = tailPrefixCacheRef.current;
    if (
      !lowerSearchQuery &&
      cache &&
      cache.turnBreaks === view.turnBreaks &&
      cache.turnDurations === view.turnDurations &&
      cache.turnActive === turnActive &&
      cache.adapter === adapter &&
      cache.seams === seams &&
      cache.openStepKeys === openStepKeys &&
      cache.workflows === workflows &&
      cache.subagents === subagents &&
      cache.locale === locale &&
      cache.yesterdayLabel === copy.yesterdayLabel &&
      view.items.length > cache.splitRawIdx &&
      unchangedTimelinePrefix(cache.rawItems, view.items, cache.splitRawIdx)
    ) {
      let hasNonUserInTail = false;
      for (let i = cache.splitRawIdx + 1; i < view.items.length; i += 1) {
        if (view.items[i]!.kind !== "user") {
          hasNonUserInTail = true;
          break;
        }
      }
      let brokenByNewTurnBreak = false;
      if (hasNonUserInTail && view.turnBreaks && view.turnBreaks.length > 0) {
        for (let i = cache.splitRawIdx; i < view.items.length; i += 1) {
          if (view.turnBreaks.includes(view.items[i]!.id)) {
            brokenByNewTurnBreak = true;
            break;
          }
        }
      }

      if (hasNonUserInTail && !brokenByNewTurnBreak) {
        cache.rawItems = view.items;
        const tailRaw = view.items.slice(cache.splitRawIdx);
        const tailOrdered = desktopTimelineItems(
          cardsAtTurnEnd(tailRaw, view.turnBreaks),
          workflows,
          subagents,
        );

        const prevTailOrdered = cache.lastTailOrdered;
        const orderedSame =
          prevTailOrdered !== undefined &&
          prevTailOrdered.length === tailOrdered.length &&
          tailOrdered.every((it, idx) => it === prevTailOrdered[idx]);
        const nextOrderedItems =
          orderedSame && cache.lastOrderedItems
            ? cache.lastOrderedItems
            : cache.prefixOrderedItems.concat(tailOrdered);

        const rawTailRows = foldTurnTimeline(tailOrdered, openStepKeys, foldOptions);
        const prevTailRows = cache.lastTailRows;
        let tailRowsAllSame =
          prevTailRows !== undefined && prevTailRows.length === rawTailRows.length;
        const tailRows = prevTailRows
          ? rawTailRows.map((r, idx) => {
              const prevR = prevTailRows[idx];
              if (prevR && sameTurnRow(r, prevR)) return prevR;
              tailRowsAllSame = false;
              return r;
            })
          : rawTailRows;

        if (
          tailRowsAllSame &&
          cache.lastRows &&
          cache.lastDisplayEntries &&
          cache.lastKeyLookup
        ) {
          cache.lastTailOrdered = tailOrdered;
          cache.lastOrderedItems = nextOrderedItems;
          return {
            orderedItems: nextOrderedItems,
            effectiveOpenSteps: openStepKeys,
            rows: cache.lastRows,
            displayEntries: cache.lastDisplayEntries,
            entryIndexByKey: cache.lastKeyLookup,
            prefixEntryLen: cache.prefixDisplayEntries.length,
          };
        }

        const rawTailEntries = buildDisplayEntriesSlice(
          tailRows,
          openStepKeys,
          locale,
          copy.yesterdayLabel,
          clockNowRef.current,
          cache.prefixRows.length,
          cache.prefixPreviousTs,
        );
        const prevTailEntries = cache.lastTailDisplayEntries;
        const tailEntries = prevTailEntries
          ? rawTailEntries.map((e, idx) => {
              const prevE = prevTailEntries[idx];
              return prevE && sameDisplayEntry(e, prevE) ? prevE : e;
            })
          : rawTailEntries;

        const nextRows = cache.prefixRows.concat(tailRows);
        const nextDisplayEntries = cache.prefixDisplayEntries.concat(tailEntries);
        const tailKeys = tailEntries.map(displayEntryKey);
        const prevTailKeys = cache.lastTailKeys;
        const keysSame =
          prevTailKeys !== undefined &&
          prevTailKeys.length === tailKeys.length &&
          tailKeys.every((k, idx) => k === prevTailKeys[idx]);

        let nextKeyLookup: EntryIndexLookup;
        if (keysSame && cache.lastKeyLookup) {
          nextKeyLookup = cache.lastKeyLookup;
        } else {
          const pLen = cache.prefixDisplayEntries.length;
          const tailMap = new Map<string, number>();
          for (let i = 0; i < tailKeys.length; i += 1) {
            tailMap.set(tailKeys[i]!, pLen + i);
          }
          const prefixMap = cache.prefixKeyMap;
          nextKeyLookup = {
            get(key: string) {
              return tailMap.get(key) ?? prefixMap.get(key);
            },
          };
        }

        cache.lastTailOrdered = tailOrdered;
        cache.lastOrderedItems = nextOrderedItems;
        cache.lastTailRows = tailRows;
        cache.lastRows = nextRows;
        cache.lastTailDisplayEntries = tailEntries;
        cache.lastDisplayEntries = nextDisplayEntries;
        cache.lastTailKeys = tailKeys;
        cache.lastKeyLookup = nextKeyLookup;

        return {
          orderedItems: nextOrderedItems,
          effectiveOpenSteps: openStepKeys,
          rows: nextRows,
          displayEntries: nextDisplayEntries,
          entryIndexByKey: nextKeyLookup,
          prefixEntryLen: cache.prefixDisplayEntries.length,
        };
      }
    }

    const fullOrdered = desktopTimelineItems(
      cardsAtTurnEnd(view.items, view.turnBreaks),
      workflows,
      subagents,
    );

    // A search opens any folded turn-work block or top-level step run that holds a match.
    // Expanded turn-work blocks render their individual items directly (single-layer), so one pass suffices.
    let nextOpenSteps: ReadonlySet<string> = openStepKeys;
    let initialFolded: TurnTimelineRow[] | undefined;
    if (lowerSearchQuery) {
      const matches = (item: TimelineItem) => timelineItemMatchesQuery(item, lowerSearchQuery);
      let expanded: Set<string> | undefined;
      initialFolded = foldTurnTimeline(fullOrdered, openStepKeys, foldOptions);
      for (const row of initialFolded) {
        if (row.type === "work" && !openStepKeys.has(row.key) && row.items.some(matches)) {
          expanded ??= new Set(openStepKeys);
          expanded.add(row.key);
        } else if (
          row.type === "steps" &&
          !row.nested &&
          !openStepKeys.has(row.key) &&
          row.steps.some(matches)
        ) {
          expanded ??= new Set(openStepKeys);
          expanded.add(row.key);
        }
      }
      if (expanded) nextOpenSteps = expanded;
    }

    const fullRows =
      initialFolded && nextOpenSteps === openStepKeys
        ? initialFolded
        : foldTurnTimeline(fullOrdered, nextOpenSteps, foldOptions);

    const fullEntries = buildDisplayEntriesSlice(
      fullRows,
      nextOpenSteps,
      locale,
      copy.yesterdayLabel,
      clockNowRef.current,
    );

    const fullKeyMap = new Map<string, number>();
    for (let i = 0; i < fullEntries.length; i += 1) {
      fullKeyMap.set(displayEntryKey(fullEntries[i]!), i);
    }

    if (!lowerSearchQuery) {
      tailPrefixCacheRef.current = captureTimelinePrefixCache(
        view.items,
        view.index,
        fullOrdered,
        fullRows,
        fullEntries,
        fullKeyMap,
        {
          turnBreaks: view.turnBreaks,
          turnDurations: view.turnDurations,
          turnActive,
          adapter,
          seams,
          openStepKeys,
          workflows,
          subagents,
          locale,
          yesterdayLabel: copy.yesterdayLabel,
        },
      );
    } else {
      tailPrefixCacheRef.current = null;
    }

    return {
      orderedItems: fullOrdered,
      effectiveOpenSteps: nextOpenSteps,
      rows: fullRows,
      displayEntries: fullEntries,
      entryIndexByKey: fullKeyMap as EntryIndexLookup,
      prefixEntryLen: tailPrefixCacheRef.current?.prefixDisplayEntries.length ?? 0,
    };
  }, [
    adapter,
    copy.yesterdayLabel,
    foldOptions,
    locale,
    lowerSearchQuery,
    openStepKeys,
    seams,
    subagents,
    turnActive,
    view.index,
    view.items,
    view.turnBreaks,
    view.turnDurations,
    workflows,
  ]);

  const tailErrorRecovery = useMemo(() => {
    let lastErrorId: string | undefined;
    let retryBlocks: ContentBlock[] | undefined;
    for (let i = orderedItems.length - 1; i >= 0; i -= 1) {
      const candidate = orderedItems[i]!;
      if (candidate.kind === "user") break;
      if (candidate.kind === "agent" && candidate.text.trim()) break;
      if (candidate.kind === "error") {
        lastErrorId = candidate.id;
        for (let j = i - 1; j >= 0; j -= 1) {
          const prev = orderedItems[j]!;
          if (prev.kind === "user" && !prev.failed && prev.blocks.length > 0) {
            retryBlocks = prev.blocks;
            break;
          }
        }
        break;
      }
    }
    return { lastErrorId, retryBlocks };
  }, [orderedItems]);

  const handleRetryTailError = useCallback(async () => {
    const blocks = tailErrorRecovery.retryBlocks;
    if (!blocks || !online || turnActive) return;
    sessionUiStore.getState().requestFollow(sessionKey);
    try {
      await connection.store.getState().send(session.id, blocks);
    } catch (error) {
      reportDesktopError(error);
    }
  }, [connection.store, online, session.id, sessionKey, tailErrorRecovery.retryBlocks, turnActive]);

  const handleOpenModelSwitcher = useCallback(() => {
    const workspace = scrollerRef.current?.closest(".ls-session-workspace");
    const chip = workspace?.querySelector<HTMLButtonElement>(
      'button.composer-chip[data-category="model"]:not(:disabled)',
    );
    chip?.click();
  }, []);

  // Cumulative estimated/measured offsets for O(viewport) windowed virtualization on long sessions.
  // Recomputes whenever `heightVersion` bumps so measured DOM heights stay aligned with scrollTop,
  // reusing cached `prefixOffsets` in O(1) across 60 Hz tail-streaming ticks.
  const entryOffsets = useMemo(() => {
    const n = displayEntries.length;
    const heightCache = heightCacheRef.current;
    const prefixCache = tailPrefixCacheRef.current;

    if (
      prefixCache &&
      prefixEntryLen > 0 &&
      prefixCache.lastDisplayEntries === displayEntries &&
      prefixCache.prefixDisplayEntries.length === prefixEntryLen
    ) {
      if (
        !prefixCache.prefixOffsets ||
        prefixCache.prefixOffsetsHeightVersion !== heightVersion
      ) {
        const pOffsets = new Float64Array(prefixEntryLen + 1);
        computeEntryOffsetsInto(prefixCache.prefixDisplayEntries, 0, heightCache, pOffsets);
        prefixCache.prefixOffsets = pOffsets;
        prefixCache.prefixOffsetsHeightVersion = heightVersion;
      }
      const offsets = new Float64Array(n + 1);
      offsets.set(prefixCache.prefixOffsets);
      computeEntryOffsetsInto(displayEntries, prefixEntryLen, heightCache, offsets);

      const prevOffsets = prefixCache.lastOffsets;
      if (
        prevOffsets &&
        prefixCache.lastOffsetsHeightVersion === heightVersion &&
        prevOffsets.length === offsets.length
      ) {
        let sameTail = true;
        for (let i = prefixEntryLen + 1; i <= n; i += 1) {
          if (prevOffsets[i] !== offsets[i]) {
            sameTail = false;
            break;
          }
        }
        if (sameTail) return prevOffsets;
      }
      prefixCache.lastOffsets = offsets;
      prefixCache.lastOffsetsHeightVersion = heightVersion;
      return offsets;
    }

    const offsets = new Float64Array(n + 1);
    computeEntryOffsetsInto(displayEntries, 0, heightCache, offsets);
    return offsets;
  }, [displayEntries, heightVersion, prefixEntryLen]);

  const isVirtualized =
    displayEntries.length >= VIRTUALIZE_MIN_ENTRIES && viewportMetrics.clientHeight > 0;
  const isVirtualizedRef = useRef(isVirtualized);
  isVirtualizedRef.current = isVirtualized;

  const virtualWindow = useMemo(() => {
    const n = displayEntries.length;
    if (!isVirtualized || n === 0) {
      return { startIdx: 0, endIdx: n, topSpacerPx: 0, bottomSpacerPx: 0 };
    }
    const totalHeight = entryOffsets[n]!;
    let startIdx: number;
    let endIdx: number;
    let anchorIdx = -1;

    if (followRef.current) {
      const topLimit = Math.max(0, totalHeight - viewportMetrics.clientHeight - VIRTUALIZE_OVERSCAN_PX);
      let lo = 0;
      let hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (entryOffsets[mid + 1]! < topLimit) lo = mid + 1;
        else hi = mid;
      }
      startIdx = Math.min(lo, Math.max(0, n - VIRTUALIZE_TAIL_PIN));
      startIdx = startIdx & ~3;
      endIdx = n;
    } else {
      const anchor = anchorRef.current;
      if (pinnedEntryIndex === null && anchor?.entryKey) {
        anchorIdx = entryIndexByKey.get(anchor.entryKey) ?? -1;
      }
      // Keep the virtual window locked around the anchored row even when prepended history shifts
      // `entryOffsets` before `useLayoutEffect` adjusts `scroller.scrollTop`.
      const effectiveScrollTop =
        anchorIdx >= 0 && anchor
          ? Math.max(0, entryOffsets[anchorIdx]! - anchor.viewportOffset)
          : viewportMetrics.scrollTop;
      const minTop = Math.max(0, effectiveScrollTop - VIRTUALIZE_OVERSCAN_PX);
      const maxBottom =
        effectiveScrollTop + viewportMetrics.clientHeight + VIRTUALIZE_OVERSCAN_PX;
      let lo = 0;
      let hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (entryOffsets[mid + 1]! < minTop) lo = mid + 1;
        else hi = mid;
      }
      startIdx = lo & ~3;
      lo = startIdx;
      hi = n;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (entryOffsets[mid]! <= maxBottom) lo = mid + 1;
        else hi = mid;
      }
      endIdx = Math.min(n, Math.max(lo, startIdx + 4));

      if (anchorIdx >= 0) {
        if (anchorIdx < startIdx) startIdx = anchorIdx & ~3;
        if (anchorIdx >= endIdx) endIdx = Math.min(n, anchorIdx + 4);
      }
    }

    if (pinnedEntryIndex !== null && pinnedEntryIndex >= 0 && pinnedEntryIndex < n) {
      if (pinnedEntryIndex < startIdx) startIdx = pinnedEntryIndex & ~3;
      if (pinnedEntryIndex >= endIdx) endIdx = Math.min(n, pinnedEntryIndex + 4);
    }

    if (selectionAnchorIndex !== null && selectionAnchorIndex >= 0 && selectionAnchorIndex < n) {
      if (selectionAnchorIndex < startIdx) startIdx = selectionAnchorIndex & ~3;
      if (selectionAnchorIndex >= endIdx) endIdx = Math.min(n, selectionAnchorIndex + 4);
    }

    const topSpacerPx =
      startIdx > 0 && entryOffsets[startIdx]! > 0
        ? Math.max(0, Math.round(entryOffsets[startIdx]! - VIRTUALIZE_GAP_PX))
        : 0;
    const bottomSpacerPx =
      endIdx < n && totalHeight > entryOffsets[endIdx]!
        ? Math.max(0, Math.round(totalHeight - entryOffsets[endIdx]! - VIRTUALIZE_GAP_PX))
        : 0;
    return { startIdx, endIdx, topSpacerPx, bottomSpacerPx };
  }, [
    displayEntries.length,
    entryIndexByKey,
    entryOffsets,
    isVirtualized,
    pinnedEntryIndex,
    selectionAnchorIndex,
    viewportMetrics,
  ]);

  const lastEntryKeyRef = useRef<string | null>(null);
  lastEntryKeyRef.current =
    displayEntries.length > 0 ? displayEntryKey(displayEntries[displayEntries.length - 1]!) : null;

  const virtualWindowStartRef = useRef(virtualWindow.startIdx);
  virtualWindowStartRef.current = virtualWindow.startIdx;

  const measureVisibleEntries = useCallback((): {
    changed: boolean;
    needsRewindow: boolean;
  } => {
    const track = trackRef.current;
    if (!track) return { changed: false, needsRewindow: false };
    const cache = heightCacheRef.current;
    const children = track.children;
    const entryEls: HTMLElement[] = [];
    for (let i = 0; i < children.length; i++) {
      const el = children[i] as HTMLElement;
      if (el.dataset.entryKey) entryEls.push(el);
    }
    let changed = false;
    let nonTailChanged = false;
    let tailMeasured: number | null = null;
    for (let i = 0; i < entryEls.length; i++) {
      const el = entryEls[i]!;
      const key = el.dataset.entryKey!;
      let measured = el.offsetHeight;
      const hasNext = i + 1 < entryEls.length;
      if (hasNext) {
        const curTop = el.getBoundingClientRect().top;
        const nextTop = entryEls[i + 1]!.getBoundingClientRect().top;
        const slotAdvance = Math.round(nextTop - curTop - VIRTUALIZE_GAP_PX);
        if (slotAdvance > 0) measured = slotAdvance;
      }
      if (measured <= 0) continue;
      const prev = cache.get(key);
      // The window's last row has no next row to measure to, so its own height leaves out the
      // margin to its successor. Writing that over the slot measured while the successor was
      // mounted flips the row between two heights: each one moves the window, which remounts or
      // drops the successor, and the layout effect loops until React gives up (#185). Only the
      // session's final row, which never has a successor, is measured by its own height twice.
      if (!hasNext && prev !== undefined && key !== lastEntryKeyRef.current) continue;
      if (prev === undefined || Math.abs(prev - measured) >= 2) {
        cache.set(key, measured);
        changed = true;
        if (key === lastEntryKeyRef.current) {
          tailMeasured = measured;
        } else {
          nonTailChanged = true;
        }
      }
    }
    if (!changed) return { changed: false, needsRewindow: false };
    if (nonTailChanged || !followRef.current) {
      if (tailMeasured !== null) lastTailBumpedHeightRef.current = tailMeasured;
      return { changed: true, needsRewindow: true };
    }
    // Follow mode + only the streaming tail grew: skip O(n) offset rebuild on every token unless
    // the tail grew by a meaningful chunk.
    if (
      tailMeasured !== null &&
      Math.abs(tailMeasured - lastTailBumpedHeightRef.current) >= TAIL_HEIGHT_REWINDOW_STEP_PX
    ) {
      lastTailBumpedHeightRef.current = tailMeasured;
      return { changed: true, needsRewindow: true };
    }
    return { changed: true, needsRewindow: false };
  }, []);

  const syncViewportMetrics = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const pending = pendingRestoreRef.current;
    const nextTop = pending
      ? Math.round(pending.scrollTop / 64) * 64
      : Math.round(scroller.scrollTop / 64) * 64;
    const nextHeight = scroller.clientHeight > 0 ? scroller.clientHeight : initialViewportHeight();
    setViewportMetrics((prev) =>
      prev.scrollTop === nextTop && prev.clientHeight === nextHeight
        ? prev
        : { scrollTop: nextTop, clientHeight: nextHeight },
    );
  }, []);

  const noteAnchor = useCallback(() => {
    // While following the bottom we never restore a top anchor, so skip layout reads to avoid
    // forced reflows on every streaming frame.
    if (followRef.current) {
      anchorRef.current = null;
      return;
    }
    const scroller = scrollerRef.current;
    const track = trackRef.current;
    if (!scroller || !track) return;
    const scrollerRect = scroller.getBoundingClientRect();
    const viewTop = scrollerRect.top;
    const viewBottom = scrollerRect.bottom;
    const node = firstVisibleRow(track, viewTop, viewBottom);
    if (!node) {
      anchorRef.current = null;
      return;
    }
    const viewportOffset = node.getBoundingClientRect().top - viewTop;
    anchorRef.current = {
      node,
      entryKey: node.dataset.entryKey!,
      contentTop: viewportOffset + scroller.scrollTop,
      viewportOffset,
    };
  }, []);

  const writeScrollTop = useCallback((scroller: HTMLDivElement, top: number) => {
    const before = scroller.scrollTop;
    scroller.scrollTop = top;
    lastScrollTopRef.current = scroller.scrollTop;
    if (scroller.scrollTop !== before) {
      expectedTopRef.current = scroller.scrollTop;
    }
  }, []);

  // Measuring feeds the window and the window feeds measuring. Should two measurements of one
  // layout ever disagree again, the rest waits for the next frame instead of looping inside one
  // commit until React throws and the whole conversation is replaced by the error card.
  const settleBudgetRef = useRef({ used: 0, frame: 0 });
  const spendSettleBudget = useCallback((retry: () => void): boolean => {
    const budget = settleBudgetRef.current;
    if (budget.used < SETTLE_PASSES_PER_FRAME) {
      budget.used += 1;
      if (!budget.frame) {
        budget.frame = requestAnimationFrame(() => {
          budget.frame = 0;
          budget.used = 0;
        });
      }
      return true;
    }
    if (budget.used === SETTLE_PASSES_PER_FRAME) {
      budget.used += 1;
      cancelAnimationFrame(budget.frame);
      budget.frame = requestAnimationFrame(() => {
        budget.frame = 0;
        budget.used = 0;
        retry();
      });
    }
    return false;
  }, []);

  useEffect(
    () => () => {
      cancelAnimationFrame(settleBudgetRef.current.frame);
      settleBudgetRef.current = { used: 0, frame: 0 };
    },
    [],
  );

  /** After any change of height: back to the newest message, or the top row where it was. */
  const settle = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    if (pendingRestoreRef.current) return;
    const { needsRewindow } = measureVisibleEntries();
    // A native drag/touch scroll can move the viewport before its scroll event. A layout
    // or streaming update in that interval must not write the old follow position back.
    if (
      followRef.current &&
      !smoothJumpRef.current.active &&
      scroller.scrollTop < lastScrollTopRef.current - END_EPSILON_PX &&
      scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > END_EPSILON_PX
    ) {
      followRef.current = false;
      noteAnchor();
    }
    if (followRef.current) {
      if (smoothJumpRef.current.active) return;
      const before = scroller.scrollTop;
      writeScrollTop(scroller, scroller.scrollHeight);
      anchorRef.current = null;
      if (
        isVirtualizedRef.current &&
        (needsRewindow || Math.abs(scroller.scrollTop - before) >= 64) &&
        spendSettleBudget(() => settleRef.current())
      ) {
        if (needsRewindow) setHeightVersion((v) => v + 1);
        syncViewportMetrics();
      }
      return;
    }
    const anchor = anchorRef.current;
    let adjusted = false;
    if (anchor) {
      const viewTop = scroller.getBoundingClientRect().top;
      // Regrouping a turn can replace its DOM node. Restore the same keyed row if it
      // survived; otherwise keep the current viewport, never its distance from the tail.
      const node = anchor.node.isConnected
        ? anchor.node
        : Array.from(trackRef.current?.children ?? []).find(
            (el) => (el as HTMLElement).dataset.entryKey === anchor.entryKey,
          );
      if (node) {
        const currentContentTop = node.getBoundingClientRect().top - viewTop + scroller.scrollTop;
        const layoutDelta = currentContentTop - anchor.contentTop;
        if (Math.abs(layoutDelta) >= 0.5) {
          writeScrollTop(scroller, scroller.scrollTop + layoutDelta);
          adjusted = true;
        }
      }
    }
    const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    markAtBottom(distance <= END_EPSILON_PX);
    if (adjusted || !anchor || !anchor.node.isConnected) {
      noteAnchor();
    }
    if (
      isVirtualizedRef.current &&
      (needsRewindow || adjusted) &&
      spendSettleBudget(() => settleRef.current())
    ) {
      if (needsRewindow) setHeightVersion((v) => v + 1);
      syncViewportMetrics();
    }
  }, [markAtBottom, measureVisibleEntries, noteAnchor, spendSettleBudget, syncViewportMetrics, writeScrollTop]);
  const settleRef = useRef(settle);
  settleRef.current = settle;

  // Restore saved scroll position when returning to a previously visited session.
  const applyPendingRestore = useCallback(() => {
    const pending = pendingRestoreRef.current;
    const scroller = scrollerRef.current;
    const track = trackRef.current;
    if (!pending || !scroller || !track || displayEntries.length === 0 || scroller.clientHeight <= 0) {
      return;
    }
    const idx = entryIndexByKey.get(pending.anchorEntryKey);
    if (idx === undefined) {
      pendingRestoreRef.current = null;
      followRef.current = true;
      markAtBottom(true);
      settleRef.current();
      return;
    }
    const node = Array.from(track.children).find(
      (el) => (el as HTMLElement).dataset.entryKey === pending.anchorEntryKey,
    ) as HTMLElement | undefined;
    if (!node) {
      if (isVirtualized && pinnedEntryIndex !== idx) {
        writeScrollTop(scroller, Math.max(0, entryOffsets[idx]! - pending.viewportOffset));
        setPinnedEntryIndex(idx);
        syncViewportMetrics();
      }
      return;
    }
    const viewTop = scroller.getBoundingClientRect().top;
    const delta = node.getBoundingClientRect().top - viewTop - pending.viewportOffset;
    if (Math.abs(delta) >= 0.5) {
      writeScrollTop(scroller, Math.max(0, scroller.scrollTop + delta));
    }
    pendingRestoreRef.current = null;
    followRef.current = false;
    const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    markAtBottom(distance <= END_EPSILON_PX);
    noteAnchor();
    if (isVirtualizedRef.current) syncViewportMetrics();
    if (pinnedEntryIndex !== null) setPinnedEntryIndex(null);
  }, [
    displayEntries.length,
    entryIndexByKey,
    entryOffsets,
    isVirtualized,
    markAtBottom,
    noteAnchor,
    pinnedEntryIndex,
    syncViewportMetrics,
    writeScrollTop,
  ]);
  const applyPendingRestoreRef = useRef(applyPendingRestore);
  applyPendingRestoreRef.current = applyPendingRestore;

  useLayoutEffect(() => {
    applyPendingRestore();
  }, [applyPendingRestore, viewportMetrics.clientHeight]);

  // Persist reading position & measured height cache per session on unmount so returning feels instant.
  useEffect(() => {
    const key = sessionKey;
    const scroller = scrollerRef.current;
    const heightCache = heightCacheRef.current;
    return () => {
      writeTimelineScrollMemory(key, {
        follow: followRef.current,
        anchorEntryKey: anchorRef.current?.entryKey ?? pendingRestoreRef.current?.anchorEntryKey ?? null,
        viewportOffset: anchorRef.current?.viewportOffset ?? pendingRestoreRef.current?.viewportOffset ?? 0,
        scrollTop: scroller?.scrollTop ?? lastScrollTopRef.current,
        heights: new Map(heightCache),
      });
    };
  }, [sessionKey]);

  // Flag unseen new messages arriving while the reader is scrolled up.
  useEffect(() => {
    if (view.lastSeq > lastSeenSeqRef.current) {
      lastSeenSeqRef.current = view.lastSeq;
      if (!isAtBottomRef.current && !followRef.current) {
        setHasUnseenBelow(true);
      }
    } else if (view.lastSeq < lastSeenSeqRef.current) {
      lastSeenSeqRef.current = view.lastSeq;
    }
  }, [view.lastSeq]);

  // Text released by the streaming smoother, images and highlighting all change height without a
  // new render here; the observer sees every one of them before paint.
  useEffect(() => {
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => settle());
    observer.observe(track);
    return () => observer.disconnect();
  }, [settle]);

  useLayoutEffect(() => {
    settle();
  }, [
    rows,
    view.permissions.length,
    turnActive,
    promptPhase,
    ready,
    virtualWindow.startIdx,
    virtualWindow.endIdx,
    virtualWindow.topSpacerPx,
    virtualWindow.bottomSpacerPx,
    settle,
  ]);

  const finishSmoothJump = useCallback(() => {
    if (smoothJumpRef.current.timer !== null) {
      clearTimeout(smoothJumpRef.current.timer);
      smoothJumpRef.current.timer = null;
    }
    smoothJumpRef.current.active = false;
  }, []);

  // Sending or clicking “jump to bottom” is explicit, even if a native scroll event is pending.
  const scrollToBottom = useCallback(
    (options?: { smooth?: boolean }) => {
      const scroller = scrollerRef.current;
      if (!scroller) return;
      pendingRestoreRef.current = null;
      followRef.current = true;
      anchorRef.current = null;
      markAtBottom(true);
      const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      const shouldSmooth =
        Boolean(options?.smooth) &&
        distance > 2 &&
        distance <= Math.max(scroller.clientHeight, 600) * 1.5 &&
        !timelinePrefersReducedMotion() &&
        typeof scroller.scrollTo === "function";
      if (shouldSmooth) {
        finishSmoothJump();
        smoothJumpRef.current.active = true;
        const onEnd = () => {
          finishSmoothJump();
          if (followRef.current && scrollerRef.current) {
            writeScrollTop(scrollerRef.current, scrollerRef.current.scrollHeight);
            if (isVirtualizedRef.current) syncViewportMetrics();
          }
        };
        scroller.addEventListener("scrollend", onEnd, { once: true });
        smoothJumpRef.current.timer = setTimeout(() => {
          scroller.removeEventListener("scrollend", onEnd);
          onEnd();
        }, 420);
        scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
        return;
      }
      finishSmoothJump();
      writeScrollTop(scroller, scroller.scrollHeight);
      if (isVirtualizedRef.current) syncViewportMetrics();
    },
    [finishSmoothJump, markAtBottom, syncViewportMetrics, writeScrollTop],
  );

  useLayoutEffect(() => {
    if (ui.followNonce) scrollToBottom();
  }, [scrollToBottom, ui.followNonce]);

  useEffect(() => {
    if (mountedSessionKeyRef.current === sessionKey) return;
    mountedSessionKeyRef.current = sessionKey;
    fetchingEarlierRef.current = false;
    stalledAtRef.current = null;
    followAutoFillCountRef.current = 0;
    heightCacheRef.current.clear();
    lastTailBumpedHeightRef.current = 0;
    setHeightVersion(0);
    setPinnedEntryIndex(null);
    setSelectionAnchorIndex(null);
    setHasUnseenBelow(false);
    setSeams(new Set());
  }, [sessionKey]);

  useEffect(
    () => () => {
      finishSmoothJump();
      if (scrollRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(scrollRafRef.current);
      }
    },
    [finishSmoothJump],
  );

  // Keyboard shortcuts forwarded to timeline: ⌘↓ jump to bottom, PageUp/PageDown from composer.
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onJumpBottom = () => scrollToBottom({ smooth: true });
    const onPageScroll = (event: Event) => {
      const scroller = scrollerRef.current;
      if (!scroller) return;
      const direction = (event as CustomEvent<{ direction?: -1 | 1 }>).detail?.direction;
      if (direction !== -1 && direction !== 1) return;
      const step = Math.max(200, Math.round(scroller.clientHeight * 0.85)) * direction;
      if (direction < 0) {
        finishSmoothJump();
        followRef.current = false;
        followAutoFillCountRef.current = 0;
        noteAnchor();
      }
      const nextTop = Math.max(
        0,
        Math.min(scroller.scrollHeight - scroller.clientHeight, scroller.scrollTop + step),
      );
      if (typeof scroller.scrollTo === "function" && !timelinePrefersReducedMotion()) {
        scroller.scrollTo({ top: nextTop, behavior: "smooth" });
      } else {
        scroller.scrollTop = nextTop;
      }
    };
    window.addEventListener(TIMELINE_JUMP_BOTTOM_EVENT, onJumpBottom);
    window.addEventListener(TIMELINE_PAGE_SCROLL_EVENT, onPageScroll);
    return () => {
      window.removeEventListener(TIMELINE_JUMP_BOTTOM_EVENT, onJumpBottom);
      window.removeEventListener(TIMELINE_PAGE_SCROLL_EVENT, onPageScroll);
    };
  }, [finishSmoothJump, noteAnchor, scrollToBottom]);

  // Keep the selection's anchor row mounted across virtual window scroll so drag-selection never collapses.
  useEffect(() => {
    if (!isVirtualized || typeof document === "undefined") {
      setSelectionAnchorIndex(null);
      return undefined;
    }
    const onSelectionChange = () => {
      const track = trackRef.current;
      const sel = window.getSelection?.();
      if (!track || !sel || sel.isCollapsed || !sel.anchorNode || !track.contains(sel.anchorNode)) {
        setSelectionAnchorIndex((prev) => (prev === null ? prev : null));
        return;
      }
      const el =
        sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode.parentElement;
      const rowEl = el?.closest<HTMLElement>("[data-entry-key]");
      const key = rowEl?.dataset.entryKey;
      const idx = key ? entryIndexByKey.get(key) : undefined;
      setSelectionAnchorIndex((prev) => (idx === undefined ? null : prev === idx ? prev : idx));
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [entryIndexByKey, isVirtualized]);

  useEffect(() => {
    if (online) stalledAtRef.current = null;
  }, [online]);

  const triggerLoadEarlier = useCallback(
    async (asked = false) => {
      if (
        fetchingEarlierRef.current ||
        loadingEarlier ||
        view.startSeq <= 0 ||
        !online ||
        !ready
      ) {
        return;
      }
      if (!asked && stalledAtRef.current !== null) return;
      const following = followRef.current;
      if (!asked && following && followAutoFillCountRef.current >= MAX_FOLLOW_AUTO_FILL_PAGES) {
        return;
      }
      if (!asked && following) {
        followAutoFillCountRef.current += 1;
      }
      const beforeStartSeq = view.startSeq;
      const seamCandidate = topItemIdRef.current;
      fetchingEarlierRef.current = true;
      stalledAtRef.current = null;
      try {
        // Record the current top item as a fold seam so prepended history doesn't merge across it
        // and replace the anchored DOM node.
        if (seamCandidate) {
          setSeams((prev) => (prev.has(seamCandidate) ? prev : new Set(prev).add(seamCandidate)));
        }
        // The anchor keeps the reader's place when the page lands; nothing to restore on failure.
        const landed = await connection.store.getState().loadEarlier(session.id);
        const nextStartSeq =
          connection.store.getState().views[session.id]?.startSeq ?? beforeStartSeq;
        if (!landed || nextStartSeq >= beforeStartSeq) {
          stalledAtRef.current = Date.now();
        }
      } catch (error) {
        stalledAtRef.current = Date.now();
        reportDesktopError(error);
      } finally {
        fetchingEarlierRef.current = false;
      }
      if (stalledAtRef.current === null) {
        setAutoLoadTick((n) => n + 1);
      }
    },
    [connection.store, loadingEarlier, online, ready, session.id, view.startSeq],
  );

  const maybeAutoLoadEarlier = useCallback(
    (options?: { allowStalledRetry?: boolean; requireLayout?: boolean; aggressive?: boolean }) => {
      const scroller = scrollerRef.current;
      if (!scroller || pendingRestoreRef.current) return;
      if (options?.requireLayout && scroller.clientHeight <= 0) return;
      if (view.startSeq <= 0 || !online || !ready || loadingEarlier || fetchingEarlierRef.current) {
        return;
      }
      const threshold = earlierPrefetchThreshold(scroller, followRef.current, Boolean(options?.aggressive));
      if (scroller.scrollTop >= threshold) {
        stalledAtRef.current = null;
        return;
      }
      // If a fast scrollbar jump landed near the top before the virtualizer mounted entry 0,
      // wait one frame for entry 0 to mount and anchor so prepended history keeps the reader's spot.
      if (isVirtualizedRef.current && virtualWindowStartRef.current > 0 && !anchorRef.current) {
        return;
      }
      if (stalledAtRef.current !== null) {
        if (
          !options?.allowStalledRetry ||
          Date.now() - stalledAtRef.current < STALLED_RETRY_COOLDOWN_MS
        ) {
          return;
        }
      }
      void triggerLoadEarlier(Boolean(options?.allowStalledRetry));
    },
    [loadingEarlier, online, ready, triggerLoadEarlier, view.startSeq],
  );

  const maybeAutoLoadEarlierRef = useRef(maybeAutoLoadEarlier);
  maybeAutoLoadEarlierRef.current = maybeAutoLoadEarlier;

  // After layout settles (initial open with folded rows, a page of subagent-only updates that added
  // little height, collapsing steps, or reconnecting), keep loading automatically if still near top.
  useEffect(() => {
    maybeAutoLoadEarlierRef.current({ requireLayout: true });
  }, [autoLoadTick, loadingEarlier, online, ready, rows.length, view.startSeq, virtualWindow.startIdx]);

  // Measure actual scroller height synchronously before first paint so virtualization uses exact height.
  useLayoutEffect(() => {
    syncViewportMetrics();
  }, [syncViewportMetrics]);

  // Growing the viewport (e.g. maximizing the window) updates virtualizer metrics and can bring
  // the top edge into the prefetch zone. Mounted once per session (zero 60 Hz teardown/recreate).
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pendingRestoreRef.current) {
        applyPendingRestoreRef.current();
      }
      syncViewportMetrics();
      settle();
      maybeAutoLoadEarlierRef.current({ requireLayout: true });
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [settle, syncViewportMetrics]);

  // Turn Outline and Find jumps: a target folded into a step run is opened first; if off-window
  // in the virtualizer, jump straight to its cached offset and pin it until mounted.
  useEffect(() => {
    if (ui.scrollToItemId) pendingJumpRef.current = ui.scrollToItemId;
  }, [ui.scrollNonce, ui.scrollToItemId]);

  useEffect(() => {
    const itemId = pendingJumpRef.current;
    const scroller = scrollerRef.current;
    if (!itemId || !scroller) return;
    const foldedWork = rows.find(
      (row) => row.type === "work" && row.items.some((entry) => entry.id === itemId),
    );
    if (foldedWork?.type === "work" && !effectiveOpenSteps.has(foldedWork.key)) {
      setOpenStepKeys((prev) => new Set(prev).add(foldedWork.key));
      return;
    }
    const folded = rows.find(
      (row) => row.type === "steps" && !row.nested && row.steps.some((step) => step.id === itemId),
    );
    if (folded?.type === "steps" && !effectiveOpenSteps.has(folded.key)) {
      setOpenStepKeys((prev) => new Set(prev).add(folded.key));
      return;
    }
    const escapedId =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(itemId)
        : itemId.replace(/["\\]/g, "\\$&");
    const target = scroller.querySelector<HTMLElement>(
      `[data-turn-item-id="${escapedId}"]`,
    );
    if (!target) {
      const entryIdx = isVirtualized
        ? displayEntries.findIndex((entry) => entryContainsItemId(entry, itemId))
        : -1;
      if (entryIdx >= 0 && pinnedEntryIndex !== entryIdx) {
        followRef.current = false;
        anchorRef.current = null;
        markAtBottom(false);
        const approxTop = Math.max(0, entryOffsets[entryIdx]! - scroller.clientHeight * 0.35);
        writeScrollTop(scroller, approxTop);
        setPinnedEntryIndex(entryIdx);
        syncViewportMetrics();
        return;
      }
      // Its entry is mounted (pinned last commit, or nothing is virtualised) or not in this view
      // at all, yet no node carries the id (e.g. a subagent hidden in a collapsed group). Waiting
      // cannot find it; keeping the request would re-run this on every streamed batch and yank the
      // view whenever a matching node turned up later, with the pin holding rows mounted meanwhile.
      pendingJumpRef.current = null;
      if (pinnedEntryIndex !== null) setPinnedEntryIndex(null);
      return;
    }
    pendingJumpRef.current = null;
    followRef.current = false;
    markAtBottom(false);
    let scrolledRange = false;
    if (searchQuery && supportsCustomHighlights() && itemId === ui.activeSearchItemId) {
      const range = applySessionHighlights(trackRef.current, searchQuery, {
        itemId: ui.activeSearchItemId,
        occurrenceInItem: ui.activeSearchOccurrence,
      });
      scrolledRange = scrollHighlightRangeIntoView(scroller, range);
    }
    if (!scrolledRange && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ block: "center" });
    }
    noteAnchor();
    if (pinnedEntryIndex !== null) setPinnedEntryIndex(null);
  }, [
    displayEntries,
    effectiveOpenSteps,
    entryOffsets,
    isVirtualized,
    markAtBottom,
    noteAnchor,
    pinnedEntryIndex,
    rows,
    searchQuery,
    syncViewportMetrics,
    ui.activeSearchItemId,
    ui.activeSearchOccurrence,
    ui.scrollNonce,
    writeScrollTop,
  ]);

  // DOM-layer lossless search highlights via CSS Custom Highlight API (`CSS.highlights`):
  // paints all visible matches + active match without mutating DOM or breaking Shiki colors.
  // A search-only MutationObserver refreshes ranges whenever async Shiki tokens or expanded logs land.
  useLayoutEffect(() => {
    if (!supportsCustomHighlights()) return undefined;
    const track = trackRef.current;
    if (!track || !searchQuery) {
      clearSessionHighlights();
      return undefined;
    }

    const paint = () => {
      applySessionHighlights(track, searchQuery, {
        itemId: ui.activeSearchItemId,
        occurrenceInItem: ui.activeSearchOccurrence,
      });
    };

    paint();

    if (typeof MutationObserver === "undefined") {
      return () => clearSessionHighlights();
    }

    let rafId: number | null = null;
    const observer = new MutationObserver(() => {
      if (typeof requestAnimationFrame !== "function") {
        paint();
        return;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        paint();
      });
    });
    observer.observe(track, { childList: true, subtree: true, characterData: true });

    return () => {
      observer.disconnect();
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      clearSessionHighlights();
    };
  }, [
    effectiveOpenSteps,
    rows,
    searchQuery,
    ui.activeSearchIndex,
    ui.activeSearchItemId,
    ui.activeSearchOccurrence,
    virtualWindow.endIdx,
    virtualWindow.startIdx,
  ]);

  const handleScroll = () => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const currentTop = scroller.scrollTop;
    const expected = expectedTopRef.current;
    expectedTopRef.current = null;
    if (expected !== null && Math.abs(currentTop - expected) <= 1) {
      lastScrollTopRef.current = currentTop;
      return;
    }
    if (smoothJumpRef.current.active) {
      lastScrollTopRef.current = currentTop;
      if (displayEntries.length >= VIRTUALIZE_MIN_ENTRIES && scrollRafRef.current === null) {
        if (typeof requestAnimationFrame === "function") {
          scrollRafRef.current = requestAnimationFrame(() => {
            scrollRafRef.current = null;
            syncViewportMetrics();
          });
        } else {
          syncViewportMetrics();
        }
      }
      return;
    }
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = currentTop;
    const scrolledUp = currentTop < prevTop - 0.5;
    const scrolledDown = currentTop > prevTop + 0.5;
    const distance = scroller.scrollHeight - currentTop - scroller.clientHeight;
    const atEnd = distance <= END_EPSILON_PX;
    // Trackpad momentum can briefly reverse direction near the bottom. That isn't a
    // request to follow; only reaching the end (or an explicit jump/send) opts back in.
    if (scrolledUp || !atEnd) {
      followRef.current = false;
    } else if (scrolledDown) {
      followRef.current = true;
    }
    if (!followRef.current) followAutoFillCountRef.current = 0;
    markAtBottom(followRef.current || atEnd);
    noteAnchor();
    maybeAutoLoadEarlier({ aggressive: scrolledUp });
    if (displayEntries.length >= VIRTUALIZE_MIN_ENTRIES) {
      if (typeof requestAnimationFrame === "function") {
        if (scrollRafRef.current === null) {
          scrollRafRef.current = requestAnimationFrame(() => {
            scrollRafRef.current = null;
            syncViewportMetrics();
          });
        }
      } else {
        syncViewportMetrics();
      }
    }
  };

  // Reading back starts with the wheel, a key or the scrollbar, before the scroll event lands;
  // stop following right away or a streamed chunk would pull the view back down first.
  const stopFollowing = () => {
    finishSmoothJump();
    const scroller = scrollerRef.current;
    if (scroller && scroller.scrollHeight <= scroller.clientHeight + 1) return;
    followAutoFillCountRef.current = 0;
    if (!followRef.current) return;
    followRef.current = false;
    noteAnchor();
  };


  const historicalCutoff = Math.max(0, rows.length - 16);
  // When JS virtualization is active, mounted rows are already bounded to the viewport window;
  // disable CSS `content-visibility: auto` so offscreen overscan rows report their true heights
  // instead of collapsing to 72px and poisoning `heightCacheRef`.
  const allowHistoricalCV = !isVirtualized && !lowerSearchQuery;
  const showLiveRow = turnActive || promptPhase !== undefined;
  const jumpBottomLabel = t("desktop.timeline.jumpToBottom");

  const renderTimelineRow = (
    row: TurnTimelineRow,
    idx: number,
    nested = false,
    entryKey?: string,
  ) => {
    const isHistorical = allowHistoricalCV && !nested && idx < historicalCutoff;
    if (row.type === "work") {
      return (
        <TurnWorkRow
          key={row.key}
          entryKey={entryKey}
          workKey={row.key}
          steps={row.steps}
          durationMs={row.durationMs}
          open={effectiveOpenSteps.has(row.key)}
          historical={isHistorical}
          onToggle={toggleStepRun}
        />
      );
    }
    if (row.type === "steps") {
      return (
        <StepSummaryRow
          key={row.key}
          entryKey={entryKey}
          stepKey={row.key}
          steps={row.steps}
          open={effectiveOpenSteps.has(row.key)}
          historical={isHistorical}
          onToggle={toggleStepRun}
        />
      );
    }
    // Only pass a non-empty `searchQuery` to items that actually match, so `⌘F` never mounts
    // unrelated collapsed tool bodies or lifts giant-log truncation across the whole session.
    const itemSearchQuery =
      lowerSearchQuery && timelineItemMatchesQuery(row.item, lowerSearchQuery)
        ? searchQuery
        : "";
    const planActive = row.item.kind === "plan" && turnActive && row.item.id === view.planId;
    const isActionableTailError =
      row.item.kind === "error" && row.item.id === tailErrorRecovery.lastErrorId;
    return (
      <TimelineItemRow
        key={row.item.id}
        entryKey={entryKey}
        item={row.item}
        historical={isHistorical && !itemSearchQuery}
        compact={nested}
        online={online}
        waitingForApproval={planActive ? view.permissions.length > 0 : row.item.kind === "tool" && waitingToolIds.has(row.item.id)}
        isSubagentTabOpen={activeSubagentId === row.item.id}
        connection={connection}
        sessionId={session.id}
        cwd={session.cwd}
        sessionKey={sessionKey}
        searchQuery={itemSearchQuery}
        isTurnActive={planActive || (row.item.kind === "notice" && turnActive)}
        showItemQuestions={showItemQuestions}
        wrapUpOpen={row.item.id === openWrapUpId}
        onRetryError={
          isActionableTailError && tailErrorRecovery.retryBlocks && !turnActive
            ? handleRetryTailError
            : undefined
        }
        onSwitchModel={
          isActionableTailError && canSwitchModel ? handleOpenModelSwitcher : undefined
        }
        onOpenImage={openImage}
      />
    );
  };

  return (
    <Transcript.Provider value={adapter}>
      <div className="ls-timeline-stage" data-transcript={adapter.turn !== "default" ? session.agent : undefined}>
        <div
          ref={scrollerRef}
          className="ls-timeline-scroller"
          onScroll={handleScroll}
          onWheel={(event) => {
            if (event.deltaY < 0) {
              stopFollowing();
              maybeAutoLoadEarlier({
                allowStalledRetry: (scrollerRef.current?.scrollTop ?? 0) <= 1,
                requireLayout: true,
              });
            }
          }}
          onKeyDown={(event) => {
            if (["ArrowUp", "PageUp", "Home"].includes(event.key)) {
              stopFollowing();
              maybeAutoLoadEarlier({
                allowStalledRetry: (scrollerRef.current?.scrollTop ?? 0) <= 1,
                requireLayout: true,
              });
            }
          }}
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) stopFollowing();
          }}
          role="log"
          aria-live="polite"
          aria-relevant="additions"
        >
          <div ref={trackRef} className="ls-timeline-track">
            {/* Top pagination sentinel: auto-loads near top, stays clickable as a fallback */}
            {view.startSeq > 0 && (
              <div className="ls-timeline-earlier">
                <Button
                  variant="ghost"
                  size="sm"
                  loading={loadingEarlier}
                  loadingLabel={copy.loadingEarlier}
                  disabled={!online || loadingEarlier}
                  onClick={() => void triggerLoadEarlier(true)}
                >
                  {copy.loadEarlier}
                </Button>
              </div>
            )}

            {rows.length === 0 && view.permissions.length === 0 && (
              <div
                className="ls-timeline-empty"
                data-loading={!ready ? "true" : undefined}
                role="status"
              >
                {ready ? (
                  copy.emptyTimeline
                ) : (
                  <>
                    <span className="ls-sr-only">{copy.loadingHistory}</span>
                    <div className="ls-timeline-skeleton" aria-hidden="true">
                      <div className="ls-timeline-skeleton__user">
                        <Skeleton width="44%" height={40} radius="lg" />
                      </div>
                      <div className="ls-timeline-skeleton__agent">
                        <Skeleton width="88%" lines={3} height={14} radius="xs" />
                        <Skeleton width="34%" height={18} radius="sm" />
                      </div>
                      <div className="ls-timeline-skeleton__user">
                        <Skeleton width="32%" height={36} radius="lg" />
                      </div>
                      <div className="ls-timeline-skeleton__agent">
                        <Skeleton width="76%" lines={2} height={14} radius="xs" />
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}

            {virtualWindow.topSpacerPx > 0 && (
              <div
                className="ls-timeline-spacer"
                style={{ blockSize: virtualWindow.topSpacerPx }}
                aria-hidden="true"
              />
            )}

            {displayEntries
              .slice(virtualWindow.startIdx, virtualWindow.endIdx)
              .map((entry) => {
                const key = displayEntryKey(entry);
                if (entry.kind === "time") {
                  const exactTime = formatExactTimestamp(entry.ts, locale);
                  return (
                    <div
                      key={entry.key}
                      data-entry-key={key}
                      className="ls-timeline-item ls-timeline-time-sep"
                      data-row-kind="time"
                    >
                      <Tooltip content={exactTime || undefined}>
                        <time
                          dateTime={entry.ts > 0 ? new Date(entry.ts).toISOString() : undefined}
                          title={exactTime || undefined}
                        >
                          {entry.label}
                        </time>
                      </Tooltip>
                    </div>
                  );
                }
                if (entry.kind === "nested-group") {
                  const groupHistorical =
                    allowHistoricalCV &&
                    entry.rows[entry.rows.length - 1]!.index < historicalCutoff;
                  return (
                    <div
                      key={entry.key}
                      data-entry-key={key}
                      className="ls-timeline-nested-group"
                      data-historical={groupHistorical ? "true" : undefined}
                    >
                      {entry.rows.map(({ row, index }) => renderTimelineRow(row, index, true))}
                    </div>
                  );
                }
                if (entry.kind === "subagent-group") {
                  const groupHistorical =
                    allowHistoricalCV && entry.lastIndex < historicalCutoff;
                  const groupHasMatch = Boolean(
                    lowerSearchQuery &&
                      entry.items.some((item) =>
                        timelineItemMatchesQuery(item, lowerSearchQuery),
                      ),
                  );
                  return (
                    <SubagentGroupRow
                      key={entry.key}
                      entryKey={key}
                      items={entry.items}
                      historical={groupHistorical && !groupHasMatch}
                      online={online}
                      activeSubagentId={activeSubagentId}
                      searchQuery={groupHasMatch ? searchQuery : ""}
                      connection={connection}
                      sessionId={session.id}
                    />
                  );
                }
                return renderTimelineRow(entry.row, entry.index, false, key);
              })}

            {virtualWindow.bottomSpacerPx > 0 && (
              <div
                className="ls-timeline-spacer"
                style={{ blockSize: virtualWindow.bottomSpacerPx }}
                aria-hidden="true"
              />
            )}

            {/* Pending Session Approvals & Questions */}
            {view.permissions.map((perm) => (
              <div key={perm.requestId} data-turn-item-id={perm.requestId}>
                <ApprovalCard
                  permission={perm}
                  connection={connection}
                  sessionId={session.id}
                  cwd={session.cwd}
                  sessionKey={sessionKey}
                />
              </div>
            ))}

            {/* Session-level non-blocking async questions (newer hosts; older ones carry them on the agent's message) */}
            {session.asyncQuestions && session.asyncQuestions.length > 0 && (
              <AsyncQuestionsBar
                questions={session.asyncQuestions}
                connection={connection}
                sessionId={session.id}
              />
            )}

            {/* Live running turn indicator & elapsed clock; before the turn starts, what this send is doing */}
            {showLiveRow && (
              <LiveTurnRow
                view={view}
                asking={Boolean(session.asyncQuestions?.length)}
                pendingLabel={
                  turnActive
                    ? undefined
                    : promptPhase === "sending"
                      ? copy.sendingPrompt
                      : copy.startingTurn
                }
                onCancel={
                  online && turnActive
                    ? () => reportOnFailure(connection.store.getState().cancel(session.id))
                    : undefined
                }
              />
            )}

            {systemNote && (
              <div className="ls-notice-card">
                <DesktopIcon name="info" size="sm" />
                <span>{systemNote}</span>
              </div>
            )}
          </div>

          {/* Sticky inside `.ls-timeline-scroller` (with zero bottom padding) so scroll-state queries work natively. */}
          <div className="ls-jump-bottom-anchor">
            <button
              type="button"
              className="ls-jump-bottom-btn"
              data-visible={!isAtBottom}
              data-unseen={!isAtBottom && hasUnseenBelow ? "true" : undefined}
              aria-label={jumpBottomLabel}
              title={jumpBottomLabel}
              tabIndex={isAtBottom ? -1 : undefined}
              onClick={() => scrollToBottom({ smooth: true })}
            >
              <DesktopIcon name="arrow-down" size="sm" />
            </button>
          </div>
        </div>

        {/* Flush to the bottom edge of `.ls-timeline-stage` (no floating mid-text strip) and hidden at bottom. */}
        <div
          className="ls-timeline-bottom-fade"
          data-visible={!isAtBottom}
          aria-hidden="true"
        />
      </div>

      <SelectionActions
        scrollerRef={scrollerRef}
        trackRef={trackRef}
        computerKey={computerKey}
        sessionId={session.id}
        sideSupported={sideSupported}
      />

      {/* Lightbox dialog for message / tool images */}
      <ImageLightboxDialog
        image={lightboxState?.image ?? null}
        gallery={lightboxState?.gallery}
        onSelectImage={(next) =>
          setLightboxState((prev) => (prev ? { ...prev, image: next } : { image: next, gallery: [next] }))
        }
        onClose={() => setLightboxState(null)}
      />
    </Transcript.Provider>
  );
}

/* ============================================================================
 * Finished-Turn Collapsed Work Disclosure (Codex-style single quiet line above final answer)
 * ============================================================================ */

const TurnWorkRow = memo(
  function TurnWorkRow({
    entryKey,
    workKey,
    steps,
    durationMs,
    open,
    historical,
    onToggle,
  }: {
    entryKey?: string;
    workKey: string;
    steps: Step[];
    durationMs?: number;
    open: boolean;
    historical: boolean;
    onToggle: (key: string) => void;
  }) {
    // The summary is worked out from every step of the turn; one malformed step must cost this
    // row only, so the computing component sits inside the row's boundary.
    return (
      <div
        className="ls-timeline-item"
        data-entry-key={entryKey}
        data-row-kind="work"
        data-historical={historical ? "true" : undefined}
      >
        <TimelineEntryBoundary resetKey={steps}>
          <TurnWorkButton
            workKey={workKey}
            steps={steps}
            durationMs={durationMs}
            open={open}
            onToggle={onToggle}
          />
        </TimelineEntryBoundary>
      </div>
    );
  },
  (prev, next) =>
    prev.entryKey === next.entryKey &&
    prev.workKey === next.workKey &&
    prev.durationMs === next.durationMs &&
    prev.open === next.open &&
    prev.historical === next.historical &&
    prev.onToggle === next.onToggle &&
    (prev.steps === next.steps ||
      (prev.steps.length === next.steps.length &&
        prev.steps.every((s, idx) => s === next.steps[idx]))),
);

function TurnWorkButton({
  workKey,
  steps,
  durationMs,
  open,
  onToggle,
}: {
  workKey: string;
  steps: Step[];
  durationMs?: number;
  open: boolean;
  onToggle: (key: string) => void;
}) {
  const { locale } = useI18n();
  const summary = useMemo(() => describeTurnWork(steps, durationMs, locale), [durationMs, locale, steps]);
  return (
    <button
      type="button"
      className="ls-turn-work-btn"
      aria-expanded={open}
      onClick={() => onToggle(workKey)}
    >
      <span>{summary.label}</span>
      {summary.agentFailureNote && (
        <span className="ls-step-failure-note" data-agent-failed="true">
          {summary.agentFailureNote}
        </span>
      )}
      <DiffStatBadge added={summary.tally.added} removed={summary.tally.removed} />
      <span className="ls-turn-work-chevron" aria-hidden="true">
        <DesktopIcon name="chevron-right" size="xs" />
      </span>
    </button>
  );
}

/* ============================================================================
 * Folded Steps Summary Row (Neutral ink for tool failures; danger ONLY for failed subagents)
 * ============================================================================ */

const StepSummaryRow = memo(
  function StepSummaryRow({
    entryKey,
    stepKey,
    steps,
    open,
    historical,
    onToggle,
  }: {
    entryKey?: string;
    stepKey: string;
    steps: Step[];
    open: boolean;
    historical: boolean;
    onToggle: (key: string) => void;
  }) {
    return (
      <div
        className="ls-timeline-item"
        data-entry-key={entryKey}
        data-row-kind="tool"
        data-historical={historical ? "true" : undefined}
      >
        <TimelineEntryBoundary resetKey={steps}>
          <StepSummaryButton stepKey={stepKey} steps={steps} open={open} onToggle={onToggle} />
        </TimelineEntryBoundary>
      </div>
    );
  },
  (prev, next) =>
    prev.entryKey === next.entryKey &&
    prev.stepKey === next.stepKey &&
    prev.open === next.open &&
    prev.historical === next.historical &&
    prev.onToggle === next.onToggle &&
    (prev.steps === next.steps ||
      (prev.steps.length === next.steps.length &&
        prev.steps.every((s, idx) => s === next.steps[idx]))),
);

function StepSummaryButton({
  stepKey,
  steps,
  open,
  onToggle,
}: {
  stepKey: string;
  steps: Step[];
  open: boolean;
  onToggle: (key: string) => void;
}) {
  const { locale } = useI18n();
  const tally = useMemo(() => tallySteps(steps), [steps]);
  const adapter = useContext(Transcript);
  const summaryText = useMemo(() => adapter.summary(steps, locale) ?? describeSteps(tally, locale), [adapter, steps, locale, tally]);
  const failureNote = useMemo(() => describeFailures(tally, locale), [locale, tally]);
  const hasAgentFailure = tally.failedAgents > 0;
  return (
    <button
      type="button"
      className="ls-step-summary-btn"
      aria-expanded={open}
      onClick={() => onToggle(stepKey)}
    >
      <span className="ls-step-summary-chevron">
        <DesktopIcon name="chevron-right" size="xs" />
      </span>
      <span>{summaryText}</span>
      {failureNote && (
        <span
          className="ls-step-failure-note"
          data-agent-failed={hasAgentFailure ? "true" : undefined}
        >
          {failureNote}
        </span>
      )}
      <DiffStatBadge added={tally.added} removed={tally.removed} />
    </button>
  );
}

/* ============================================================================
 * Individual Timeline Item Dispatcher
 * ============================================================================ */

interface TimelineItemRowProps {
  entryKey?: string;
  item: TimelineItem;
  historical: boolean;
  compact?: boolean;
  online: boolean;
  waitingForApproval: boolean;
  isSubagentTabOpen: boolean;
  connection: Connection;
  sessionId: string;
  cwd: string;
  sessionKey: string;
  searchQuery: string;
  isTurnActive: boolean;
  /** Older hosts carry async questions only on the agent's message; newer ones on the session. */
  showItemQuestions: boolean;
  /** Only the newest wrap-up, with nothing said since, still takes a reply. */
  wrapUpOpen: boolean;
  onRetryError?: () => Promise<void>;
  onSwitchModel?: () => void;
  onOpenImage: (src: string, alt: string) => void;
}

const TimelineItemRow = memo(function TimelineItemRow({
  entryKey,
  item,
  historical,
  compact = false,
  online,
  waitingForApproval,
  isSubagentTabOpen,
  connection,
  sessionId,
  cwd,
  sessionKey,
  searchQuery,
  isTurnActive,
  showItemQuestions,
  wrapUpOpen,
  onRetryError,
  onSwitchModel,
  onOpenImage,
}: TimelineItemRowProps) {
  const hasCode = useMemo(() => timelineItemHasCodeBlock(item), [item]);
  if (item.kind === "turn-end" && item.stopReason === "end_turn") return null;
  return (
    <div
      className="ls-timeline-item"
      data-entry-key={entryKey}
      data-turn-item-id={item.id}
      data-row-kind={rowKindOf(item)}
      data-historical={historical ? "true" : undefined}
      data-has-code={hasCode ? "true" : undefined}
    >
      <TimelineEntryBoundary resetKey={item}>
        {item.kind === "user" && (
          <UserTurnRow
            item={item}
            online={online}
            connection={connection}
            sessionId={sessionId}
            cwd={cwd}
            searchQuery={searchQuery}
            onOpenImage={onOpenImage}
          />
        )}
        {item.kind === "agent" && (
          <AgentTurnRow
            item={item}
            connection={connection}
            sessionId={sessionId}
            cwd={cwd}
            searchQuery={searchQuery}
            showQuestions={showItemQuestions}
            onOpenImage={onOpenImage}
          />
        )}
        {item.kind === "thought" && (
          <ThoughtTurnRow
            item={item}
            searchQuery={searchQuery}
            connection={connection}
            sessionId={sessionId}
            cwd={cwd}
          />
        )}
        {item.kind === "tool" && (
          <ToolCallRow
            item={item}
            compact={compact}
            online={online}
            waitingForApproval={waitingForApproval}
            isSubagentTabOpen={isSubagentTabOpen}
            connection={connection}
            sessionId={sessionId}
            cwd={cwd}
            sessionKey={sessionKey}
            searchQuery={searchQuery}
            wrapUpOpen={wrapUpOpen}
            onOpenImage={onOpenImage}
          />
        )}
        {item.kind === "plan" && (
          <PlanTurnCard
            item={item}
            active={isTurnActive}
            waiting={waitingForApproval}
            connection={connection}
            sessionId={sessionId}
            cwd={cwd}
            searchQuery={searchQuery}
            onOpenImage={onOpenImage}
          />
        )}
        {item.kind === "notice" && (
          <NoticeTurnRow item={item} isTurnActive={isTurnActive} />
        )}
        {item.kind === "error" && (
          <ErrorTurnCard
            item={item}
            online={online}
            onRetry={onRetryError}
            onSwitchModel={onSwitchModel}
          />
        )}
        {item.kind === "permission-result" && <PermissionResultRow item={item} />}
        {item.kind === "driver" && <DriverChangeRow item={item} />}
        {item.kind === "turn-end" && <TurnEndRow item={item} />}
      </TimelineEntryBoundary>
    </div>
  );
});

/* ============================================================================
 * User Turn
 * ============================================================================ */

interface TurnFileAttachment {
  label: string;
  tooltip: string;
  icon: DesktopIconName;
  target?: { path: string; line?: number; endLine?: number };
  externalUrl?: string;
  audio?: Extract<ContentBlock, { type: "audio" }>;
  text?: string;
}

function attachmentImagesOf(block: ContentBlock): Extract<ContentBlock, { type: "image" }>[] {
  if (block.type === "image") return [block];
  if (block.type === "resource_link" && block.kind !== "skill" && isImageResource(block.uri, block.mimeType)) {
    return [{ type: "image", mimeType: block.mimeType || "image/*", uri: block.uri }];
  }
  if (block.type === "resource") {
    const { mimeType, blob, assetUri } = block.resource;
    if (mimeType?.startsWith("image/") && (blob || assetUri)) {
      return [{ type: "image", mimeType, data: blob, uri: assetUri }];
    }
  }
  return [];
}

function decodeAttachmentUriName(uri: string): string {
  const stripped = uri.replace(/^attachment:/, "");
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

function formatAudioAttachmentLabel(mimeType: string | undefined, locale: Locale): string {
  const base = locale === "en" ? "Audio" : locale === "ja" ? "音声" : "音频";
  const sub = mimeType?.split("/")[1]?.split(";")[0]?.trim();
  if (!sub) return base;
  const tag = sub.replace(/^mpeg$/i, "MP3").replace(/^x-/i, "").toUpperCase();
  return `${base} · ${tag}`;
}

function extractTurnFileAttachments(
  blocks: readonly ContentBlock[],
  cwd: string | undefined,
  locale: Locale,
): TurnFileAttachment[] {
  const out: TurnFileAttachment[] = [];
  for (const block of blocks) {
    if (block.type === "resource_link") {
      if (block.kind !== "skill" && isImageResource(block.uri, block.mimeType)) {
        continue;
      }
      if (block.kind !== "skill" && /^https?:\/\//i.test(block.uri)) {
        out.push({
          label: block.name?.trim() || block.uri,
          tooltip: block.uri,
          icon: "external-link",
          externalUrl: block.uri,
        });
        continue;
      }
      const target =
        block.kind !== "skill"
          ? resolveFileHrefTarget(block.uri, cwd) ?? undefined
          : undefined;
      const fallbackName = target
        ? basenameOfPath(target.path)
        : basenameOfPath(block.uri);
      const label = block.name?.trim() || fallbackName || block.uri;
      const tooltip = target ? formatFileTargetTooltip(target, cwd) : block.uri;
      const icon: DesktopIconName =
        block.kind === "skill"
          ? "sparkles"
          : block.mimeType === "inode/directory"
            ? "folder"
            : "paperclip";
      out.push({ label, tooltip, icon, target });
    } else if (block.type === "resource") {
      const { uri, text, mimeType, blob, assetUri } = block.resource;
      if (mimeType?.startsWith("image/") && (blob || assetUri) && text === undefined) continue;
      const audio = mimeType?.startsWith("audio/") && (blob || assetUri)
        ? { type: "audio" as const, mimeType, data: blob, uri: assetUri } : undefined;
      const isVirtualAttachment = uri.startsWith("attachment:");
      const target = isVirtualAttachment
        ? undefined
        : resolveFileHrefTarget(uri, cwd) ?? undefined;
      const label = isVirtualAttachment
        ? decodeAttachmentUriName(uri)
        : target
          ? basenameOfPath(target.path)
          : basenameOfPath(uri);
      const tooltip = target ? formatFileTargetTooltip(target, cwd) : label || uri;
      out.push({
        label: label || "attachment",
        tooltip,
        icon: audio ? "volume-2" : text !== undefined ? "file-text" : "paperclip",
        target, text, audio,
      });
    } else if (block.type === "audio") {
      const label = formatAudioAttachmentLabel(block.mimeType, locale);
      out.push({
        label,
        tooltip: block.mimeType || label,
        icon: "volume-2",
        ...(!block.data && block.uri && /^https:\/\//i.test(block.uri)
          ? { externalUrl: block.uri, icon: "external-link" as const, tooltip: block.uri }
          : { audio: block }),
      });
    }
  }
  return out;
}

// Fetch session media only after an explicit click. Never use a tool-provided
// URL as an audio source or silently contact a third-party server.
function AudioChip({ block, label, connection, sessionId }: {
  block: Extract<ContentBlock, { type: "audio" }>;
  label: string;
  connection: Connection;
  sessionId: string;
}) {
  const { locale } = useI18n();
  const [source, setSource] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const fail = () => {
    setSource(undefined);
    setFailed(true);
  };
  const open = async () => {
    setBusy(true);
    setFailed(false);
    try {
      const src = block.data
        ? `data:${block.mimeType};base64,${block.data}`
        : block.uri && /^linkshell-event:\d+\/\d+$/.test(block.uri)
          ? await connection.store.getState().loadImage(sessionId, block.uri)
          : block.uri;
      if (src && /^data:audio\/[\w.+-]+;base64,/i.test(src)) setSource(src);
      else fail();
    } catch {
      fail();
    } finally {
      setBusy(false);
    }
  };
  if (source) return <audio className="ls-turn-audio" controls preload="none" src={source} aria-label={label} onError={fail} />;
  const error = locale === "zh" ? "音频无法播放" : locale === "ja" ? "音声を再生できません" : "Unable to play audio";
  return (
    <button type="button" className="ls-turn-attachment-chip" disabled={busy} onClick={() => void open()}>
      <DesktopIcon name={busy ? "spinner" : "volume-2"} size="xs" />
      <span className="ls-turn-attachment-chip__name">{failed ? `${error} · ${widgetCopy[locale].retry}` : label}</span>
    </button>
  );
}

function TurnAttachmentChips({
  attachments,
  className,
  testId,
  connection,
  sessionId,
}: {
  attachments: readonly TurnFileAttachment[];
  className: string;
  testId: string;
  connection: Connection;
  sessionId: string;
}) {
  if (attachments.length === 0) return null;
  return (
    <div className={className} data-testid={testId}>
      {attachments.map((entry, idx) =>
        entry.audio ? (
          <AudioChip key={`${sessionId}:${entry.tooltip}:${idx}`} block={entry.audio} label={entry.label}
            connection={connection} sessionId={sessionId} />
        ) : entry.text !== undefined ? (
          <details key={`${entry.tooltip}:${idx}`} className="ls-turn-resource">
            <summary className="ls-turn-attachment-chip" title={entry.tooltip}>
              <DesktopIcon name={entry.icon} size="xs" />
              <span className="ls-turn-attachment-chip__name">{entry.label}</span>
              <DesktopIcon name="chevron-down" size="xs" />
            </summary>
            <pre>{entry.text}</pre>
            {entry.target && (
              <button type="button" className="ls-turn-attachment-chip" title={entry.tooltip}
                onClick={() => openFileInInspector(connection.computer.key, sessionId, entry.target!.path, entry.target!.line, entry.target!.endLine)}>
                <DesktopIcon name="external-link" size="xs" />
                <span className="ls-turn-attachment-chip__name">{entry.label}</span>
              </button>
            )}
          </details>
        ) : entry.target ? (
          <button
            key={`${entry.tooltip}:${idx}`}
            type="button"
            className="ls-turn-attachment-chip"
            title={entry.tooltip}
            onClick={() =>
              openFileInInspector(
                connection.computer.key,
                sessionId,
                entry.target!.path,
                entry.target!.line,
                entry.target!.endLine,
              )
            }
          >
            <DesktopIcon name={entry.icon} size="xs" />
            <span className="ls-turn-attachment-chip__name">{entry.label}</span>
          </button>
        ) : entry.externalUrl ? (
          <button
            key={`${entry.tooltip}:${idx}`}
            type="button"
            className="ls-turn-attachment-chip"
            title={entry.tooltip}
            onClick={() => openExternalUrl(entry.externalUrl!)}
          >
            <DesktopIcon name={entry.icon} size="xs" />
            <span className="ls-turn-attachment-chip__name">{entry.label}</span>
          </button>
        ) : (
          <span
            key={`${entry.tooltip}:${idx}`}
            className="ls-turn-attachment-chip"
            data-static="true"
            title={entry.tooltip}
          >
            <DesktopIcon name={entry.icon} size="xs" />
            <span className="ls-turn-attachment-chip__name">{entry.label}</span>
          </span>
        ),
      )}
    </div>
  );
}

const UserTurnRow = memo(function UserTurnRow({
  item,
  online,
  connection,
  sessionId,
  cwd,
  searchQuery,
  onOpenImage,
}: {
  item: Extract<TimelineItem, { kind: "user" }>;
  online: boolean;
  connection: Connection;
  sessionId: string;
  cwd: string;
  searchQuery: string;
  onOpenImage: (src: string, alt: string) => void;
}) {
  const copy = useSessionCopy();
  const { locale } = useI18n();

  const parsedView = useMemo(() => userMessageView(item.blocks), [item.blocks]);
  const rawText = useMemo(() => userMessageText(item.blocks), [item.blocks]);
  // The way this message asked the agent to work its turn (Boost, Swarm, Teamwork…).
  const reportedMode = useClientSelector(connection, (s) => s.views[sessionId]?.turnModes?.[item.id], undefined);
  const turnMode = useMemo(
    () => turnModeOf(reportedMode ? { turnModes: { [item.id]: reportedMode } } : undefined, item),
    [item, reportedMode],
  );
  const replies = useMemo(
    () => (rawText ? questionReplies(rawText) : undefined),
    [rawText],
  );
  const imageBlocks = useMemo(
    () =>
      item.blocks.flatMap(attachmentImagesOf),
    [item.blocks],
  );
  const fileBlocks = useMemo(
    () => extractTurnFileAttachments(item.blocks, cwd, locale),
    [cwd, item.blocks, locale],
  );

  if (
    parsedView.hidden &&
    imageBlocks.length === 0 &&
    fileBlocks.length === 0 &&
    !item.agentMessages?.length
  ) {
    return null;
  }

  if (parsedView.event) {
    return (
      <div className="ls-notice-card">
        <DesktopIcon name="clock" size="xs" />
        <span>{userEventLabel(parsedView.event)}</span>
      </div>
    );
  }

  const localClientId = item.id.startsWith("local-") ? item.id.slice("local-".length) : undefined;

  const failure = item.failed && (item.failureCode || item.failureReason)
    ? describeActionError(item.failureCode ? RpcError.app(item.failureCode as AppErrorCode, item.failureReason ?? "") : item.failureReason,
        copy.failedDelivery, locale)
    : undefined;

  const handleForkHere = async () => {
    if (!online) return;
    try {
      const forked = await connection.store.getState().forkSession(sessionId, {
        itemId: item.id,
      });
      routerStore.getState().openSession(connection.computer.key, forked.id);
    } catch (error) {
      reportDesktopError(error);
    }
  };

  const focusComposerEnd = () => {
    requestComposerFocus();
    requestAnimationFrame(() => {
      const area = document.querySelector<HTMLTextAreaElement>(".ls-composer-box textarea");
      if (!area) return;
      const end = area.value.length;
      area.setSelectionRange(end, end);
      area.scrollTop = area.scrollHeight;
    });
  };

  const handleQuoteMessage = () => {
    if (!parsedView.text) return;
    composerQuotes
      .getState()
      .add(draftKeyFor(connection.computer.key, sessionId), parsedView.text);
    focusComposerEnd();
  };

  const handleReuseMessage = () => {
    if (!parsedView.text) return;
    composerDrafts
      .getState()
      .update(draftKeyFor(connection.computer.key, sessionId), parsedView.text);
    focusComposerEnd();
  };

  const exactTimestamp = item.ts > 0 ? formatExactTimestamp(item.ts, locale) : "";
  const compactTimestamp =
    item.ts > 0
      ? formatTimelineClock(item.ts, Date.now(), locale, copy.yesterdayLabel)
      : "";

  const sentSlash = parsedView.text ? parseSentSlashCommand(parsedView.text) : null;
  const slashStartsPlain =
    Boolean(sentSlash?.rest) &&
    !/^\s*(?:#{1,6}\s|>|```|~~~|[-*+]\s|\d+\.\s|\|)/.test(sentSlash!.rest);

  const hasBubbleContent = Boolean(
    (item.agentMessages && item.agentMessages.length > 0) ||
      (replies && replies.length > 0) ||
      parsedView.text,
  );

  return (
    <div className="ls-turn-user">
      {turnMode && (
        <span className="ls-turn-mode" data-mode={turnMode}>
          {turnModeLabel(turnMode, locale)}
        </span>
      )}
      {imageBlocks.length > 0 && (
        <div className="ls-user-images" data-testid="user-turn-images">
          {imageBlocks.map((img, idx) => (
            <SessionImageThumb
              key={idx}
              block={img}
              connection={connection}
              sessionId={sessionId}
              cwd={cwd}
              onOpen={onOpenImage}
            />
          ))}
        </div>
      )}
      <TurnAttachmentChips
        attachments={fileBlocks}
        className="ls-user-attachments"
        testId="user-turn-attachments"
        connection={connection}
        sessionId={sessionId}
      />
      {hasBubbleContent && (
        <div className="ls-turn-user-bubble">
          {item.agentMessages && item.agentMessages.length > 0 && (
            <div className="ls-turn-user-mail" data-before-text={parsedView.text ? "true" : undefined}>
              {item.agentMessages.map((mail, idx) => (
                <div key={idx} className="ls-turn-user-mail__item">
                  <strong>{mail.sender}: </strong>
                  {mail.summary || mail.body}
                </div>
              ))}
            </div>
          )}

          {replies && replies.length > 0 ? (
            <div className="ls-turn-user-replies">
              {replies.map((r, idx) => (
                <div key={idx} className="ls-turn-user-replies__item">
                  <span>{r.question}: </span>
                  <strong>{r.answer}</strong>
                </div>
              ))}
            </div>
          ) : (
            parsedView.text &&
            (sentSlash ? (
              <div
                className="ls-turn-user-cmd-flow"
                data-inline={slashStartsPlain ? "true" : undefined}
              >
                <span
                  className="ls-composer-cmd-token ls-user-cmd-token"
                  data-command={sentSlash.name}
                  data-mode={sentSlash.isMode ? "true" : undefined}
                  data-testid="user-turn-slash-tag"
                >
                  <DesktopIcon
                    name={slashTagIcon(sentSlash.name)}
                    size="sm"
                    className="ls-composer-cmd-token__icon"
                  />
                  <span className="ls-composer-cmd-token__name">
                    {sentSlash.isMode ? sentSlash.name : `/${sentSlash.name}`}
                  </span>
                </span>
                {sentSlash.rest ? (
                  <MarkdownView
                    text={sentSlash.rest}
                    computerKey={connection.computer.key}
                    connection={connection}
                    sessionId={sessionId}
                    cwd={cwd}
                    searchQuery={searchQuery}
                    onOpenImage={onOpenImage}
                  />
                ) : null}
              </div>
            ) : (
              <MarkdownView
                text={parsedView.text}
                computerKey={connection.computer.key}
                connection={connection}
                sessionId={sessionId}
                cwd={cwd}
                searchQuery={searchQuery}
                onOpenImage={onOpenImage}
              />
            ))
          )}
        </div>
      )}

      <div
        className="ls-turn-user-meta"
        data-always-visible={item.pending || item.failed ? "true" : undefined}
      >
        {item.pending && <span>{item.accepted ? copy.acceptedDelivery : copy.pendingDelivery}</span>}
        {item.failed && localClientId && (
          <>
            <span className="ls-turn-user-meta__failed">{copy.failedDelivery}{failure && failure !== copy.failedDelivery ? ` · ${failure}` : ""}</span>
            <Button
              variant="secondary"
              size="sm"
              disabled={!online}
              onClick={() => reportOnFailure(connection.store.getState().retry(localClientId))}
            >
              {copy.retryFailed}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => connection.store.getState().discard(localClientId)}
            >
              {copy.discardFailed}
            </Button>
          </>
        )}
        {!item.pending && !item.failed && (
          <span className="ls-turn-user-actions">
            {exactTimestamp && (
              <Tooltip content={exactTimestamp}>
                <time
                  className="ls-turn-timestamp"
                  dateTime={new Date(item.ts).toISOString()}
                  title={exactTimestamp}
                >
                  {compactTimestamp}
                </time>
              </Tooltip>
            )}
            {parsedView.text && <CopyButton value={parsedView.text} />}
            {parsedView.text && (
              <Tooltip content={copy.quoteMessage}>
                <IconButton
                  icon="quote"
                  size="icon-sm"
                  label={copy.quoteMessage}
                  onClick={handleQuoteMessage}
                />
              </Tooltip>
            )}
            {parsedView.text && (
              <Tooltip content={copy.reuseMessage}>
                <IconButton
                  icon="edit"
                  size="icon-sm"
                  label={copy.reuseMessage}
                  onClick={handleReuseMessage}
                />
              </Tooltip>
            )}
            <Tooltip content={copy.forkFromHere}>
              <IconButton
                icon="session-fork"
                size="icon-sm"
                label={copy.forkFromHere}
                disabled={!online}
                onClick={() => void handleForkHere()}
              />
            </Tooltip>
          </span>
        )}
      </div>
    </div>
  );
});

const DIRECT_THUMB_URI = /^(?:data:image\/|https?:\/\/|blob:)/i;

function SessionImageThumb({
  block,
  connection,
  sessionId,
  cwd,
  onOpen,
}: {
  block: Extract<ContentBlock, { type: "image" }>;
  connection: Connection;
  sessionId: string;
  cwd?: string;
  onOpen: (src: string, alt: string) => void;
}) {
  const copy = useSessionCopy();
  const imgRef = useRef<HTMLImageElement | null>(null);
  const inlineSrc = block.data
    ? `data:${block.mimeType || "image/png"};base64,${block.data}`
    : undefined;
  const rawUri = (block as { uri?: string }).uri;
  const isDirectUri = Boolean(rawUri && DIRECT_THUMB_URI.test(rawUri));
  const hostTarget = useMemo(
    () =>
      !inlineSrc && rawUri && !rawUri.startsWith("linkshell-event:") && !isDirectUri
        ? resolveFileHrefTarget(rawUri, cwd)
        : null,
    [cwd, inlineSrc, isDirectUri, rawUri],
  );
  const hostCacheKey = hostTarget ? `${connection.computer.key}\0${hostTarget.path}` : undefined;
  const [resolvedSrc, setResolvedSrc] = useState<string | undefined>(() =>
    inlineSrc ?? (isDirectUri ? rawUri : hostCacheKey ? desktopHostImageCache.peek(hostCacheKey) : undefined),
  );
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    if (inlineSrc) {
      setResolvedSrc(inlineSrc);
      return;
    }
    if (!rawUri) {
      setResolvedSrc(undefined);
      return;
    }
    if (isDirectUri) {
      setResolvedSrc(rawUri);
      return;
    }
    let alive = true;
    if (rawUri.startsWith("linkshell-event:")) {
      void connection.store
        .getState()
        .loadImage(sessionId, rawUri)
        .then(
          (dataUri) => {
            if (alive) setResolvedSrc(dataUri);
          },
          () => {
            if (alive) setFailed(true);
          },
        );
    } else if (hostTarget && hostCacheKey) {
      const hit = desktopHostImageCache.peek(hostCacheKey);
      if (hit) {
        setResolvedSrc(hit);
        return;
      }
      setResolvedSrc(undefined);
      void desktopHostImageCache
        .load(hostCacheKey, connection.link, hostTarget.path)
        .then(
          (dataUri) => {
            if (alive) setResolvedSrc(dataUri);
          },
          () => {
            if (alive) setFailed(true);
          },
        );
    } else {
      setResolvedSrc(undefined);
      setFailed(true);
    }
    return () => {
      alive = false;
    };
  }, [connection.link, connection.store, hostCacheKey, hostTarget, inlineSrc, isDirectUri, rawUri, sessionId]);

  const blockDims =
    typeof block.width === "number" && block.width > 0 && typeof block.height === "number" && block.height > 0
      ? { width: block.width, height: block.height }
      : undefined;

  if (!resolvedSrc) {
    return (
      <div
        className="ls-user-image-thumb ls-user-image-thumb--placeholder"
        style={blockDims ? { aspectRatio: `${blockDims.width} / ${blockDims.height}` } : undefined}
        data-openable={failed && hostTarget ? "true" : undefined}
        title={failed && hostTarget ? hostTarget.path : undefined}
        onClick={
          failed && hostTarget
            ? () => openFileInInspector(connection.computer.key, sessionId, hostTarget.path)
            : undefined
        }
      >
        <DesktopIcon name="image" size="sm" />
      </div>
    );
  }

  return (
    <span className="ls-user-image-wrap">
      <img
        ref={imgRef}
        src={resolvedSrc}
        alt={copy.attachedImage}
        width={blockDims?.width}
        height={blockDims?.height}
        decoding="async"
        className="ls-user-image-thumb"
        onClick={() => onOpen(resolvedSrc, copy.attachedImage)}
        onError={() => {
          setResolvedSrc(undefined);
          setFailed(true);
        }}
      />
      <CopyImageButton
        src={resolvedSrc}
        imgRef={imgRef}
        className="ls-image-copy-btn"
      />
    </span>
  );
}

/* ============================================================================
 * Agent Turn
 * ============================================================================ */

const AgentTurnRow = memo(function AgentTurnRow({
  item,
  connection,
  sessionId,
  cwd,
  searchQuery,
  showQuestions,
  onOpenImage,
}: {
  item: Extract<TimelineItem, { kind: "agent" }>;
  connection: Connection;
  sessionId: string;
  cwd: string;
  searchQuery: string;
  showQuestions: boolean;
  onOpenImage: (src: string, alt: string) => void;
}) {
  const { locale } = useI18n();
  const copy = useSessionCopy();
  const adapter = useContext(Transcript);
  const presentation = adapter.message(item);
  const cleaned = useMemo(() => cleanAgentHeartbeatText(item.text), [item.text]);
  const parts = useMemo(() => adapter.turn === "phased" ? transcriptParts(cleaned.text, item.streaming) : undefined,
    [adapter, cleaned.text, item.streaming]);
  const exactTimestamp = item.ts > 0 ? formatExactTimestamp(item.ts, locale) : "";
  const compactTimestamp =
    item.ts > 0
      ? formatTimelineClock(item.ts, Date.now(), locale, copy.yesterdayLabel)
      : "";
  const attachmentImages = useMemo(
    () =>
      (item.attachments ?? []).flatMap(attachmentImagesOf),
    [item.attachments],
  );
  const attachmentFiles = useMemo(
    () => extractTurnFileAttachments(item.attachments ?? [], cwd, locale),
    [cwd, item.attachments, locale],
  );

  return (
    <div className="ls-turn-agent" data-presentation={presentation}>
      {presentation === "plan" && <strong className="ls-transcript-title">{transcriptCopy(locale).plan}</strong>}
      {parts ? parts.map((part, index) => {
        if (part.type === "pending") return <span key={index}>{widgetCopy[locale].loading}</span>;
        if (part.type === "visualization") return (
          <TranscriptWidgetView key={JSON.stringify([item.id, index, part.file])} connection={connection} sessionId={sessionId} widget={part} />
        );
        return <MarkdownView key={index} text={part.text} streaming={item.streaming && index === parts.length - 1}
          computerKey={connection.computer.key} connection={connection} sessionId={sessionId} cwd={cwd}
          searchQuery={searchQuery} onOpenImage={onOpenImage} />;
      }) : cleaned.text && (
        <MarkdownView
          text={cleaned.text}
          streaming={item.streaming}
          computerKey={connection.computer.key}
          connection={connection}
          sessionId={sessionId}
          cwd={cwd}
          searchQuery={searchQuery}
          onOpenImage={onOpenImage}
        />
      )}

      {presentation === "plan" && !item.streaming && cleaned.text && (
        <DocumentQuote connection={connection} sessionId={sessionId} text={cleaned.text} source={transcriptCopy(locale).plan} />
      )}

      {attachmentImages.length > 0 && (
        <div className="ls-agent-images">
          {attachmentImages.map((img, idx) => (
            <SessionImageThumb
              key={idx}
              block={img}
              connection={connection}
              sessionId={sessionId}
              cwd={cwd}
              onOpen={onOpenImage}
            />
          ))}
        </div>
      )}

      <TurnAttachmentChips
        attachments={attachmentFiles}
        className="ls-agent-attachments"
        testId="agent-turn-attachments"
        connection={connection}
        sessionId={sessionId}
      />

      {!showQuestions && !cleaned.text && item.questions?.map((q) => <p key={q.id}>{q.title}</p>)}
      {showQuestions && !item.streaming && item.questions && item.questions.length > 0 && (
        <AsyncQuestionsBar
          questions={item.questions}
          connection={connection}
          sessionId={sessionId}
        />
      )}

      {!item.streaming && cleaned.text && (
        <div className="ls-turn-agent-actions">
          <CopyButton value={cleaned.text} revealOnHover />
          {exactTimestamp && (
            <Tooltip content={exactTimestamp}>
              <time
                className="ls-turn-timestamp ls-turn-timestamp--reveal"
                dateTime={new Date(item.ts).toISOString()}
                title={exactTimestamp}
              >
                {compactTimestamp}
              </time>
            </Tooltip>
          )}
        </div>
      )}
    </div>
  );
});

function ThoughtTurnRow({
  item,
  searchQuery,
  connection,
  sessionId,
  cwd,
}: {
  item: Extract<TimelineItem, { kind: "thought" }>;
  searchQuery: string;
  connection: Connection;
  sessionId: string;
  cwd?: string;
}) {
  const copy = useSessionCopy();
  const [hasOpened, setHasOpened] = useState(() => Boolean(searchQuery));
  const shouldMountBody = hasOpened || Boolean(searchQuery);
  if (!item.text.trim()) return null;
  return (
    <CollapsibleLog
      className="ls-timeline-thought-log"
      open={searchQuery ? true : undefined}
      defaultOpen={Boolean(searchQuery)}
      onOpenChange={(open) => {
        if (open) setHasOpened(true);
      }}
      title={
        <span className="ls-thought-summary-text">
          {copy.thoughtLabel}
        </span>
      }
    >
      {shouldMountBody ? (
        <MarkdownView
          text={item.text}
          streaming={item.streaming}
          searchQuery={searchQuery}
          computerKey={connection.computer.key}
          connection={connection}
          sessionId={sessionId}
          cwd={cwd}
        />
      ) : null}
    </CollapsibleLog>
  );
}

/** A calm hairline divider for context compaction and chapter markers. */
function TimelineDivider({
  label,
  busy = false,
  strong = false,
}: {
  label: string;
  busy?: boolean;
  strong?: boolean;
}) {
  return (
    <div
      className="ls-timeline-divider"
      data-strong={strong ? "true" : undefined}
      role="separator"
      aria-label={label}
    >
      <span className="ls-timeline-divider__line" aria-hidden="true" />
      <span className="ls-timeline-divider__label">
        {busy && <DesktopIcon name="spinner" size="xs" />}
        <span>{label}</span>
      </span>
      <span className="ls-timeline-divider__line" aria-hidden="true" />
    </div>
  );
}

/* ============================================================================
 * Tool Call Row (Neutral ink for tool non-zero exits; SubagentCard for spawned subagents)
 * ============================================================================ */

function ToolCallRow({
  item,
  compact = false,
  online,
  waitingForApproval = false,
  isSubagentTabOpen,
  connection,
  sessionId,
  cwd,
  sessionKey,
  searchQuery,
  wrapUpOpen,
  onOpenImage,
}: {
  item: ToolItem;
  compact?: boolean;
  online: boolean;
  waitingForApproval?: boolean;
  isSubagentTabOpen: boolean;
  connection: Connection;
  sessionId: string;
  cwd: string;
  sessionKey: string;
  searchQuery: string;
  wrapUpOpen: boolean;
  onOpenImage: (src: string, alt: string) => void;
}) {
  const copy = useSessionCopy();
  const { locale } = useI18n();
  const adapter = useContext(Transcript);
  const action = toolAction(item);

  const diffChanges = useMemo(
    () =>
      item.content.filter(
        (c): c is Extract<typeof c, { type: "diff" | "patch" }> =>
          c.type === "diff" || c.type === "patch",
      ),
    [item.content],
  );
  const imageOutputs = useMemo(
    () =>
      item.content.flatMap((c) => c.type === "content" ? attachmentImagesOf(c.content) : []),
    [item.content],
  );
  const fileOutputs = useMemo(
    () =>
      extractTurnFileAttachments(
        item.content.flatMap((c) => (c.type === "content" ? [c.content] : [])),
        cwd,
        locale,
      ),
    [cwd, item.content, locale],
  );
  const totalStat = useMemo(
    () =>
      diffChanges.reduce(
        (acc, change) => {
          const s = changeStat(change);
          return { added: acc.added + s.added, removed: acc.removed + s.removed };
        },
        { added: 0, removed: 0 },
      ),
    [diffChanges],
  );

  const planMarkdown = proposedPlan(item);
  const review = item.detail?.type === "review" && item.detail.phase === "finished";
  const defaultOpen =
    (!compact && (review || diffChanges.length > 0 || Boolean(planMarkdown))) || Boolean(searchQuery);
  const [hasOpened, setHasOpened] = useState(defaultOpen);
  const [showAllOutput, setShowAllOutput] = useState(false);

  // Compaction / chapter markers render as sleek hairline dividers (matching Claude Desktop & mobile).
  if (action === "compaction") {
    return (
      <TimelineDivider
        label={compactionLabel(item, locale)}
        busy={item.status === "in_progress"}
      />
    );
  }
  if (action === "chapter") {
    return (
      <TimelineDivider
        label={toolLabel(item, locale).subject ?? copy.newChapter}
        strong
      />
    );
  }

  // Wrap-up card at end of turn
  if (action === "wrap_up") {
    return (
      <WrapUpTurnCard
        item={item}
        online={online}
        connection={connection}
        sessionId={sessionId}
        cwd={cwd}
        searchQuery={searchQuery}
        open={wrapUpOpen}
        onOpenImage={onOpenImage}
      />
    );
  }

  // A session the Claude app started from this one
  if (action === "start_session") {
    return <StartedSessionCard item={item} connection={connection} />;
  }

  // Subagent spawn card
  if (item.detail?.type === "subagent" && item.detail.action === "spawn") {
    return (
      <SubagentSpawnCard
        item={item}
        online={online}
        isTabOpen={isSubagentTabOpen}
        connection={connection}
        sessionId={sessionId}
      />
    );
  }

  const rawOutcome = toolOutcome(item);
  const labelItem =
    waitingForApproval && rawOutcome === "running"
      ? { ...item, status: "pending" as const }
      : item;
  const { label, fields, emphasis, markdown, previews } = transcriptTool(adapter, labelItem, locale);
  const widget = adapter.turn !== "default" ? mcpTranscriptWidget(item) : undefined;
  const viewer = widget?.type === "mcp" && (
    <TranscriptWidgetView key={JSON.stringify([item.id, widget.server, widget.connector, widget.uri])}
      sessionId={sessionId} connection={connection} widget={widget} />
  );
  const parts = toolLabelParts(label);
  const outcome = label.outcome;
  const cmd = toolCommand(item);
  const output = toolOutput(item);
  const path = toolPath(item);
  const note = exitNote(item, locale);

  const hasBody =
    (adapter.turn !== "default" || !isQuietTool(item)) &&
    (Boolean(markdown) || Boolean(fields?.length) || Boolean(cmd) ||
      Boolean(output.trim()) ||
      Boolean(planMarkdown) ||
      diffChanges.length > 0 ||
      imageOutputs.length > 0 ||
      fileOutputs.length > 0);

  const summaryContent: ReactNode = (
    <span className="ls-tool-row-summary" data-tool-emphasis={emphasis} data-outcome={outcome}>
      {outcome === "pending" ? (
        <StatusDot tone="waiting" />
      ) : outcome === "running" ? (
        <DesktopIcon name="spinner" size="xs" />
      ) : (
        <DesktopIcon
          name={
            diffChanges.length > 0
              ? "diff-changes"
              : cmd
                ? "terminal"
                : path
                  ? "file-code"
                  : "code"
          }
          size="xs"
        />
      )}
      <span className="ls-tool-verb">{parts.verb}</span>
      {parts.subject && (
        <span
          className="ls-tool-subject"
          data-code={label.style === "code" ? "true" : undefined}
          title={parts.subject}
          onClick={
            path
              ? (e) => {
                  e.stopPropagation();
                  openFileInInspector(connection.computer.key, sessionId, path);
                }
              : undefined
          }
          style={path ? { cursor: "pointer" } : undefined}
        >
          {parts.subject}
        </span>
      )}
      {/* Neutral ink strictly enforced on non-zero tool exit / failure (`--ls-fg-3`, NEVER red) */}
      {parts.suffix && <span className="ls-tool-note">{parts.suffix}</span>}
      {label.note && <span className="ls-tool-note">· {label.note}</span>}
      <DiffStatBadge added={totalStat.added} removed={totalStat.removed} />
    </span>
  );

  if (!hasBody) {
    return <>
      <div className="ls-tool-row-inline">{summaryContent}</div>
      {viewer}
    </>;
  }

  const shouldMountBody = hasOpened || defaultOpen || Boolean(searchQuery);
  const trimmedOutput = output.trim();
  const outputTail = (() => {
    if (!shouldMountBody || !trimmedOutput || (adapter.turn === "default" && diffChanges.length > 0)) {
      return { text: "", hiddenLines: 0, totalLines: 0 };
    }
    const lines = output.replace(/\n+$/, "").split("\n");
    const exceeds =
      lines.length > MAX_INLINE_OUTPUT_LINES || output.length > MAX_INLINE_OUTPUT_CHARS;
    if (showAllOutput || Boolean(searchQuery) || !exceeds) {
      return { text: output, hiddenLines: 0, totalLines: lines.length };
    }
    const kept = lines.slice(-MAX_INLINE_OUTPUT_LINES);
    const tailText = kept.join("\n");
    const clipped =
      tailText.length > MAX_INLINE_OUTPUT_CHARS
        ? tailText.slice(-MAX_INLINE_OUTPUT_CHARS)
        : tailText;
    return {
      text: clipped,
      hiddenLines: Math.max(1, lines.length - kept.length),
      totalLines: lines.length,
    };
  })();

  return (
    <>
    <CollapsibleLog
      className="ls-timeline-tool-log"
      open={searchQuery ? true : undefined}
      defaultOpen={defaultOpen}
      onOpenChange={(open) => {
        if (open) setHasOpened(true);
      }}
      title={summaryContent}
    >
      {shouldMountBody ? (
        <div className="ls-tool-body">
          {fields?.length ? (
            <dl className="ls-transcript-fields">
              {fields.map(([key, value], index) => (
                <div key={index}><dt>{key}</dt><dd>{value}</dd></div>
              ))}
            </dl>
          ) : null}
          {previews?.map((preview, index) => <OptionPreview key={index} {...preview} />)}
          {(planMarkdown || markdown) && (
            <MarkdownView
              text={planMarkdown ?? markdown ?? ""}
              computerKey={connection.computer.key}
              connection={connection}
              sessionId={sessionId}
              cwd={emphasis === "artifact" ? transcriptDocumentBase(path, cwd) : cwd}
              searchQuery={searchQuery}
              onOpenImage={onOpenImage}
            />
          )}

          {adapter.turn !== "default" && item.status === "completed" && (planMarkdown || (emphasis === "artifact" && markdown)) && (
            <DocumentQuote connection={connection} sessionId={sessionId} text={planMarkdown || markdown || ""}
              source={emphasis === "artifact" && path ? path : transcriptCopy(locale).plan} />
          )}

          {(!markdown || emphasis !== "artifact" || adapter.verbose) && diffChanges.map((change, idx) => (
            <DiffBlock
              key={idx}
              change={change}
              computerKey={connection.computer.key}
              sessionId={sessionId}
              sessionKey={sessionKey}
              cwd={cwd}
            />
          ))}

          {cmd && (
            <pre className="ls-tool-pre" tabIndex={0}>
              $ {cmd}
            </pre>
          )}

          {outputTail.text && (
            <>
              {(outputTail.hiddenLines > 0 || showAllOutput) && (
                <button
                  type="button"
                  className="ls-tool-output-toggle"
                  onClick={() => setShowAllOutput((v) => !v)}
                >
                  {showAllOutput
                    ? copy.collapseOutput
                    : copy.showFullOutput(outputTail.hiddenLines, outputTail.totalLines)}
                </button>
              )}
              <pre className="ls-tool-pre" tabIndex={0}>
                {outputTail.text}
              </pre>
            </>
          )}

          {imageOutputs.map((block, idx) => (
            <SessionImageThumb
              key={idx}
              block={block}
              connection={connection}
              sessionId={sessionId}
              cwd={cwd}
              onOpen={onOpenImage}
            />
          ))}

          <TurnAttachmentChips
            attachments={fileOutputs}
            className="ls-tool-attachments"
            testId="tool-call-attachments"
            connection={connection}
            sessionId={sessionId}
          />

          {note && <div className="ls-tool-exit-note">{note}</div>}
        </div>
      ) : null}
    </CollapsibleLog>
    {viewer}
    </>
  );
}

/* ============================================================================
 * Subagent Group & Spawn Card (`<SubagentGlyph>` + Live Activity + Cancel)
 * ============================================================================ */

interface SubagentGroupProps {
  items: ToolItem[];
  online: boolean;
  activeSubagentId: string | null;
  searchQuery: string;
  connection: Connection;
  sessionId: string;
}

function subagentGroupPropsEqual(
  prev: SubagentGroupProps & { entryKey?: string; historical: boolean },
  next: SubagentGroupProps & { entryKey?: string; historical: boolean },
): boolean {
  if (
    prev.entryKey !== next.entryKey ||
    prev.historical !== next.historical ||
    prev.online !== next.online ||
    prev.activeSubagentId !== next.activeSubagentId ||
    prev.searchQuery !== next.searchQuery ||
    prev.connection !== next.connection ||
    prev.sessionId !== next.sessionId ||
    prev.items.length !== next.items.length
  ) {
    return false;
  }
  for (let i = 0; i < prev.items.length; i += 1) {
    if (prev.items[i] !== next.items[i]) return false;
  }
  return true;
}

/** The group's counts and ranking read every subagent's status; a malformed one must cost this
 * row only, so the computing body sits inside the row's boundary. */
const SubagentGroupRow = memo(function SubagentGroupRow({
  entryKey,
  historical,
  ...body
}: SubagentGroupProps & { entryKey?: string; historical: boolean }) {
  const stableResetKey = entryKey ?? body.items[0]?.id ?? "subagent-group";
  return (
    <div
      className="ls-timeline-item ls-subagent-group"
      data-entry-key={entryKey}
      data-row-kind="subagent"
      data-historical={historical ? "true" : undefined}
    >
      <TimelineEntryBoundary resetKey={stableResetKey}>
        <SubagentGroupBody {...body} />
      </TimelineEntryBoundary>
    </div>
  );
}, subagentGroupPropsEqual);

const SubagentGroupBody = memo(
  function SubagentGroupBody({
    items,
    online,
    activeSubagentId,
    searchQuery,
    connection,
    sessionId,
  }: SubagentGroupProps) {
    const copy = useSessionCopy();
    const [expanded, setExpanded] = useState(false);

    const stats = useMemo(() => {
      let running = 0;
      let failed = 0;
      for (const item of items) {
        const s = subagentStatusOf(item);
        if (s.isFailed) failed += 1;
        else if (s.isRunning) running += 1;
      }
      return { running, failed };
    }, [items]);

    const canCollapse = items.length > MAX_VISIBLE_SUBAGENTS_COLLAPSED;
    const isExpanded = expanded || Boolean(searchQuery) || !canCollapse;

    const visibleItems = useMemo(() => {
      if (isExpanded) return items;
      // Prioritize failed, active-tab, running, then newest — keeping original order among chosen rows.
      const ranked = items.map((item, idx) => {
        const s = subagentStatusOf(item);
        const priority = s.isFailed
          ? 4
          : item.id === activeSubagentId
            ? 3
            : s.isRunning
              ? 2
              : 1;
        return { item, idx, priority };
      });
      ranked.sort((a, b) => b.priority - a.priority || b.idx - a.idx);
      const chosen = new Set(
        ranked.slice(0, MAX_VISIBLE_SUBAGENTS_COLLAPSED).map((entry) => entry.idx),
      );
      return items.filter((_, idx) => chosen.has(idx));
    }, [activeSubagentId, isExpanded, items]);

    const hiddenCount = items.length - visibleItems.length;

    return (
      <>
        {canCollapse && (
          <div className="ls-subagent-group__head">
            <span className="ls-subagent-group__summary">
              {stats.running > 0 && <StatusDot tone="running" />}
              <span>{copy.subagentGroupTitle(items.length, stats.running, stats.failed)}</span>
            </span>
            <button
              type="button"
              className="ls-subagent-group__toggle"
              aria-expanded={isExpanded}
              onClick={() => setExpanded((v) => !v)}
            >
              {isExpanded
                ? copy.subagentGroupCollapse
                : copy.subagentGroupShowMore(hiddenCount)}
            </button>
          </div>
        )}
        <div className="ls-subagent-group__list">
          {visibleItems.map((item) => (
            <div key={item.id} data-turn-item-id={item.id}>
              <TimelineEntryBoundary resetKey={item}>
                <SubagentSpawnCard
                  item={item}
                  grouped
                  online={online}
                  isTabOpen={activeSubagentId === item.id}
                  connection={connection}
                  sessionId={sessionId}
                />
              </TimelineEntryBoundary>
            </div>
          ))}
        </div>
        {canCollapse && !isExpanded && hiddenCount > 0 && (
          <button
            type="button"
            className="ls-subagent-group__more"
            onClick={() => setExpanded(true)}
          >
            {copy.subagentGroupShowMore(hiddenCount)}
          </button>
        )}
      </>
    );
  },
  (prev, next) =>
    prev.online === next.online &&
    prev.activeSubagentId === next.activeSubagentId &&
    prev.searchQuery === next.searchQuery &&
    prev.sessionId === next.sessionId &&
    prev.connection === next.connection &&
    (prev.items === next.items ||
      (prev.items.length === next.items.length &&
        prev.items.every((item, idx) => item === next.items[idx]))),
);

interface SubagentSpawnCardProps {
  item: ToolItem;
  grouped?: boolean;
  online: boolean;
  isTabOpen: boolean;
  connection: Connection;
  sessionId: string;
}

const SubagentSpawnCard = memo(
  function SubagentSpawnCard({
    item,
    grouped = false,
    online,
    isTabOpen,
    connection,
    sessionId,
  }: SubagentSpawnCardProps) {
    const t = useT();
    const { locale } = useI18n();
    const copy = useSessionCopy();
    const [cancelling, setCancelling] = useState(false);

    const detail = item.detail?.type === "subagent" ? item.detail : undefined;
    const workflow = detail?.workflow;
    const status = subagentStatusOf(item);
    const canCancel = Boolean(status.isRunning && detail?.canCancel && detail?.nativeSessionId);
    const subagentTitle = subagentDisplay(
      { workflowName: workflow?.name, name: detail?.name, agentType: detail?.agentType, title: item.title },
      locale,
    ).title;

    const { activity, stepCount } = useMemo(
      () => summarizeSubagentActivity(item, copy, locale),
      [copy, item, locale],
    );

    const workflowSummary = workflow
      ? workflow.started !== undefined
        ? copy.workflowProgress(workflow.completed ?? 0, workflow.started)
        : copy.workflowStarting
      : undefined;

    const subtitle =
      workflowSummary ||
      (status.isRunning && activity ? activity : undefined) ||
      detail?.task ||
      activity;

    const statusLabel =
      status.state === "failed"
        ? t("desktop.timeline.agentFailed")
        : status.state === "running"
          ? copy.subagentWorking
          : status.state === "paused"
            ? copy.subagentPaused
            : status.state === "stopped"
              ? copy.subagentStopped
              : status.state === "unknown"
                ? copy.subagentUnknown
                : copy.subagentFinished;

    const handleOpenSubagentTab = () => {
      openSubagentInInspector(connection.computer.key, sessionId, {
        toolCallId: item.id,
        title: subagentTitle,
        agent: detail?.agentType,
      });
    };

    const handleCancelSubagent = async () => {
      if (!detail?.nativeSessionId || !online || cancelling) return;
      setCancelling(true);
      try {
        await connection.link.call("sessions.cancelSubagent", {
          sessionId: sessionId,
          nativeSessionId: detail.nativeSessionId,
        });
      } catch (error) {
        reportDesktopError(error);
      } finally {
        setCancelling(false);
      }
    };

    return (
      <div
        className="ls-subagent-card"
        data-grouped={grouped ? "true" : undefined}
        data-agent-failed={status.isFailed ? "true" : undefined}
        data-tab-open={isTabOpen ? "true" : undefined}
      >
        <div
          className="ls-subagent-header ls-subagent-card__head"
          role="button"
          tabIndex={0}
          aria-expanded={isTabOpen}
          onClick={handleOpenSubagentTab}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              handleOpenSubagentTab();
            }
          }}
        >
          <SubagentGlyph
            sessionId={sessionId}
            toolCallId={item.id}
            size={grouped ? "sm" : "md"}
          />
          <div className="ls-subagent-main">
            <div className="ls-subagent-title-line">
              <span className="ls-subagent-title">{subagentTitle}</span>
              {detail?.model && <span className="ls-subagent-model">{detail.model}</span>}
              {!grouped && subtitle && (
                <span className="ls-subagent-inline-task">{subtitle}</span>
              )}
            </div>
            {grouped && subtitle && <div className="ls-subagent-subtitle">{subtitle}</div>}
            {!grouped && detail?.task && subtitle !== detail.task && (
              <div className="ls-subagent-subtitle">{detail.task}</div>
            )}
          </div>

          <div className="ls-subagent-meta">
            {stepCount > 0 && (
              <span className="ls-subagent-steps">{copy.subagentStepsCount(stepCount)}</span>
            )}
            <span
              className="ls-subagent-status"
              data-state={status.state}
            >
              {status.state === "running" && <DesktopIcon name="spinner" size="xs" />}
              <span>{statusLabel}</span>
            </span>
          </div>

          {canCancel && (
            <Button
              variant="ghost"
              size="xs"
              loading={cancelling}
              disabled={!online}
              onClick={(e) => {
                e.stopPropagation();
                void handleCancelSubagent();
              }}
              onKeyDown={(e) => e.stopPropagation()}
            >
              {t("desktop.timeline.cancelSubagent")}
            </Button>
          )}

          <DesktopIcon name="chevron-right" size="xs" />
        </div>
      </div>
    );
  },
  (prev, next) => {
    if (
      prev.grouped !== next.grouped ||
      prev.online !== next.online ||
      prev.isTabOpen !== next.isTabOpen ||
      prev.sessionId !== next.sessionId ||
      prev.connection !== next.connection
    ) {
      return false;
    }
    if (prev.item === next.item) return true;
    if (
      prev.item.id !== next.item.id ||
      prev.item.status !== next.item.status ||
      prev.item.title !== next.item.title ||
      prev.item.detail !== next.item.detail ||
      prev.item.sub?.turnActive !== next.item.sub?.turnActive
    ) {
      return false;
    }
    // Avoid re-rendering when subagent streams tokens whose summarized 1-line activity didn't change.
    const prevSub = summarizeSubagentActivity(prev.item, {
      subagentThinking: "t",
      subagentWritingReply: "w",
    });
    const nextSub = summarizeSubagentActivity(next.item, {
      subagentThinking: "t",
      subagentWritingReply: "w",
    });
    return prevSub.activity === nextSub.activity && prevSub.stepCount === nextSub.stepCount;
  },
);

/* ============================================================================
 * Plan Card, WrapUp Card, Notice, Error & Live Activity
 * ============================================================================ */

function DocumentQuote({ connection, sessionId, text, source }: {
  connection: Connection;
  sessionId: string;
  text: string;
  source: string;
}) {
  const { locale } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const sections = useMemo(() => documentSections(text), [text]);
  const words = transcriptCopy(locale);
  const add = (quote: string) => {
    composerQuotes.getState().add(draftKeyFor(connection.computer.key, sessionId), quote, source);
    setExpanded(false);
    requestComposerFocus();
  };
  return (
    <div className="ls-document-quote">
      <button type="button" className="ls-tool-output-toggle" onClick={() => add(text)}>
        <DesktopIcon name="quote" size="xs" /> {words.quote}
      </button>
      {sections.length > 0 && (
        <button type="button" className="ls-tool-output-toggle" aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}>
          {expanded ? words.closeSections : words.section} <DesktopIcon name={expanded ? "chevron-up" : "chevron-down"} size="xs" />
        </button>
      )}
      {expanded && (
        <div className="ls-document-sections">
          {sections.map(section => (
            <button key={section.start} type="button" className="ls-tool-output-toggle"
              onClick={() => add(sectionQuote(text, source, section))}>
              <span style={{ paddingInlineStart: Math.max(0, section.level - 2) * 12 }}>{section.title}</span>
              <span>L{section.line}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function PlanTurnCard({
  item,
  active,
  waiting,
  connection,
  sessionId,
  cwd,
  searchQuery,
  onOpenImage,
}: {
  item: Extract<TimelineItem, { kind: "plan" }>;
  active: boolean;
  waiting: boolean;
  connection: Connection;
  sessionId: string;
  cwd: string;
  searchQuery: string;
  onOpenImage: (src: string, alt: string) => void;
}) {
  const copy = useSessionCopy();
  const { locale } = useI18n();
  const adapter = useContext(Transcript);
  const title = adapter.planTitle?.(item, locale) ?? item.title;
  const completedCount = item.entries.filter((e) => e.status === "completed").length;

  return (
    <div className="ls-plan-card">
      <div className="ls-plan-header">
        <span className="ls-plan-title">
          <DesktopIcon name="list-checks" size="sm" />
          <span>{title || copy.planLabel}</span>
        </span>
        {item.entries.length > 0 && (
          <Badge tone="neutral">
            {completedCount}/{item.entries.length}
          </Badge>
        )}
      </div>

      {item.path && (
        <TurnAttachmentChips
          attachments={extractTurnFileAttachments([{ type: "resource_link", uri: item.path, name: item.path.split(/[\\/]/).pop() || item.path }], cwd, locale)}
          className="ls-agent-attachments" testId="plan-attachments" connection={connection} sessionId={sessionId}
        />
      )}
      {item.explanation && <div className="ls-plan-explanation">{item.explanation}</div>}
      {item.entries.length > 0 && (
        <div className="ls-plan-entries" data-active={active}>
          {item.entries.map((entry, idx) => (
            <div key={idx} className="ls-plan-entry" data-status={entry.status}>
              <DesktopIcon
                name={
                  entry.status === "completed"
                    ? "check-circle"
                    : entry.status === "in_progress" && active
                      ? (waiting ? "pause" : "spinner")
                      : "clock"
                }
                size="sm"
              />
              <span>{entry.content}</span>
            </div>
          ))}
        </div>
      )}

      {item.markdown && (
        <div className="ls-plan-markdown">
          <MarkdownView
            text={item.markdown}
            computerKey={connection.computer.key}
            connection={connection}
            sessionId={sessionId}
            cwd={adapter.turn === "default" ? cwd : transcriptDocumentBase(item.path, cwd)}
            searchQuery={searchQuery}
            onOpenImage={onOpenImage}
          />
        </div>
      )}
      {item.markdown && adapter.turn !== "default" && (
        <DocumentQuote connection={connection} sessionId={sessionId} text={item.markdown} source={item.path || title || copy.planLabel} />
      )}
    </div>
  );
}

/** The Claude app's end-of-turn box (ported from the web client): a reply sends its message once; the app's own actions are done there. */
function WrapUpTurnCard({
  item,
  online,
  connection,
  sessionId,
  cwd,
  searchQuery,
  open,
  onOpenImage,
}: {
  item: ToolItem;
  online: boolean;
  connection: Connection;
  sessionId: string;
  cwd: string;
  searchQuery: string;
  open: boolean;
  onOpenImage: (src: string, alt: string) => void;
}) {
  const { locale } = useI18n();
  const copy = useSessionCopy();
  const wrap = useMemo(() => wrapUpOf(item, locale), [item, locale]);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<number>();
  const { error, setError, clearError } = useTransientActionError({
    ready: online,
    readReadyNow: () => connection.store.getState().status === "online",
    resetKey: item.id,
  });

  const reply = async (index: number, message: string) => {
    setBusy(true);
    clearError();
    try {
      const delivery = await connection.store
        .getState()
        .send(sessionId, [{ type: "text", text: message }]);
      if (delivery === "failed") {
        setError(copy.wrapUpSendFailed, {
          connectionKind:
            connection.store.getState().status !== "online" ? "disconnect" : undefined,
        });
      } else {
        setSent(index);
      }
    } catch (failure) {
      setError(describeActionError(failure, copy.wrapUpSendFailed, locale), { source: failure });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ls-plan-card">
      <div className="ls-plan-header">
        <span className="ls-wrap-up-label">{copy.wrapUpLabel}</span>
      </div>
      <div className="ls-wrap-up-body">
        {wrap.recap && (
          <MarkdownView
            text={wrap.recap}
            computerKey={connection.computer.key}
            connection={connection}
            sessionId={sessionId}
            cwd={cwd}
            searchQuery={searchQuery}
            onOpenImage={onOpenImage}
          />
        )}
        {wrap.ask && <div className="ls-wrap-up-ask">{wrap.ask}</div>}
        {wrap.actions.length > 0 && (
          <div className="ls-wrap-up-actions">
            {wrap.actions.map((act, idx) =>
              open && act.message !== undefined ? (
                <Button
                  key={idx}
                  variant={idx === 0 ? "primary" : "secondary"}
                  size="sm"
                  title={act.message}
                  loading={busy && sent === undefined}
                  disabled={!online || busy || sent !== undefined}
                  onClick={() => void reply(idx, act.message!)}
                >
                  {act.label}
                </Button>
              ) : (
                <span
                  key={idx}
                  className="ls-wrap-up-chip"
                  data-sent={sent === idx || undefined}
                  title={act.app ? copy.wrapUpAppHint : undefined}
                >
                  {act.label}
                </span>
              ),
            )}
          </div>
        )}
        {error && (
          <div className="ls-composer-send-error" role="alert">
            {error}
          </div>
        )}
      </div>
    </div>
  );
}

/** A session the Claude app started from this one: opens it when this computer has it (ported from the web client). */
function StartedSessionCard({ item, connection }: { item: ToolItem; connection: Connection }) {
  const copy = useSessionCopy();
  const { locale } = useI18n();
  const started = useMemo(() => startedSession(item, locale), [item, locale]);
  const target = useClientSelector(
    connection,
    (s) => {
      if (!started.appId) return undefined;
      const found = Object.values(s.sessions).find((candidate) => candidate.appId === started.appId);
      return found?.id;
    },
    undefined,
  );
  const targetTitle = useClientSelector(
    connection,
    (s) => (target && s.sessions[target] ? sessionTitle(s.sessions[target]) : undefined),
    undefined,
  );
  const body = (
    <>
      <DesktopIcon name={started.state === "starting" ? "spinner" : "session-fork"} size="sm" />
      <span className="ls-started-session-text">
        <strong>{started.title}</strong>
        <small>{copy.sessionCardStates[started.state]}</small>
      </span>
    </>
  );
  if (!target) {
    return (
      <div className="ls-started-session" data-state={started.state}>
        {body}
      </div>
    );
  }
  return (
    <button
      type="button"
      className="ls-started-session"
      data-state={started.state}
      title={copy.openSessionTitle(targetTitle ?? started.title)}
      onClick={() => routerStore.getState().openSession(connection.computer.key, target)}
    >
      {body}
      <DesktopIcon name="chevron-right" size="sm" />
    </button>
  );
}

function NoticeTurnRow({
  item,
  isTurnActive,
}: {
  item: Extract<TimelineItem, { kind: "notice" }>;
  isTurnActive: boolean;
}) {
  const { locale } = useI18n();
  const reconnect = reconnectOf(item.title, item.detail);
  if (reconnect) {
    return (
      <div className="ls-notice-card">
        {isTurnActive ? (
          <DesktopIcon name="spinner" size="xs" />
        ) : (
          <DesktopIcon name="check-circle" size="xs" />
        )}
        <span>{reconnectLabel(reconnect, isTurnActive, locale)}</span>
      </div>
    );
  }
  return (
    <div className="ls-notice-card" data-level={item.level}>
      <DesktopIcon
        name={item.level === "warning" ? "alert-triangle" : "info"}
        size="sm"
      />
      <div>
        <div className="ls-notice-card__title">{item.title}</div>
        {item.detail && <div>{item.detail}</div>}
      </div>
    </div>
  );
}

/** True Agent / Session Error Card (`--ls-danger` reserved strictly here and failed subagents). */
function ErrorTurnCard({
  item,
  online = true,
  onRetry,
  onSwitchModel,
}: {
  item: Extract<TimelineItem, { kind: "error" }>;
  online?: boolean;
  onRetry?: () => Promise<void>;
  onSwitchModel?: () => void;
}) {
  const copy = useSessionCopy();
  const { locale } = useI18n();
  const [detailOpen, setDetailOpen] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const presented = useMemo(() => presentError(item, locale), [item, locale]);
  const suggestRetry =
    presented.kind === "server" ||
    presented.kind === "overloaded" ||
    presented.kind === "rate_limit" ||
    presented.kind === "auth";
  const suggestSwitchModel =
    presented.kind === "server" ||
    presented.kind === "overloaded" ||
    presented.kind === "rate_limit";
  const showRetry = Boolean(suggestRetry && onRetry);
  const showSwitchModel = Boolean(suggestSwitchModel && onSwitchModel);
  const showDetailToggle = Boolean(presented.detail && presented.detail !== presented.title);

  const handleRetry = async () => {
    if (!onRetry || !online || retrying) return;
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div className="ls-error-card" role="alert">
      <div className="ls-error-title">
        <DesktopIcon name="alert-circle" size="sm" />
        <span>{presented.title}</span>
      </div>
      {presented.hint && <div className="ls-error-hint">{presented.hint}</div>}
      {(showRetry || showSwitchModel || showDetailToggle) && (
        <div className="ls-error-card__footer">
          {(showRetry || showSwitchModel) && (
            <div className="ls-error-card__actions">
              {showRetry && (
                <Button
                  size="xs"
                  variant="secondary"
                  leadingIcon="refresh"
                  loading={retrying}
                  disabled={!online}
                  onClick={() => void handleRetry()}
                >
                  {copy.retryTurnAction}
                </Button>
              )}
              {showSwitchModel && (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={!online}
                  onClick={onSwitchModel}
                >
                  {copy.switchModelAction}
                </Button>
              )}
            </div>
          )}
          {showDetailToggle && (
            <button
              type="button"
              className="ls-error-card__toggle"
              aria-expanded={detailOpen}
              onClick={() => setDetailOpen((v) => !v)}
            >
              {detailOpen ? copy.hideErrorDetails : copy.viewErrorDetails}
            </button>
          )}
        </div>
      )}
      {showDetailToggle && detailOpen ? (
        <pre className="ls-tool-pre" tabIndex={0}>
          {presented.detail}
        </pre>
      ) : null}
    </div>
  );
}

function PermissionResultRow({
  item,
}: {
  item: Extract<TimelineItem, { kind: "permission-result" }>;
}) {
  const t = useT();
  const copy = useSessionCopy();
  const outcome = permissionOutcomeOf(item);
  // U2 invariant: `closed_unknown` MUST NEVER display a checkmark or pretend approval succeeded.
  const iconName =
    outcome === "allowed" ? "check" : outcome === "denied" ? "close" : "info";
  const unknownReasonLabel =
    item.resolutionReason === "cancelled"
      ? copy.permissionCancelled
      : item.resolutionReason === "expired"
        ? copy.permissionExpired
        : item.resolutionReason === "resolved_elsewhere"
          ? copy.permissionResolvedElsewhere
          : item.resolutionReason === "host_restarted"
            ? copy.permissionHostRestarted
            : copy.permissionClosedUnknown;

  return (
    <div
      className="ls-permission-result-row"
      data-permission-outcome={outcome}
    >
      <DesktopIcon name={iconName} size="xs" />
      <span className="ls-permission-result-row__title" title={item.title}>
        {item.title}
      </span>
      {item.optionName && (
        <span className="ls-permission-result-row__outcome">· {item.optionName}</span>
      )}
      {outcome === "denied" && !item.optionName && (
        <span className="ls-permission-result-row__outcome">
          · {t("desktop.timeline.declined")}
        </span>
      )}
      {outcome === "closed_unknown" && !item.optionName && (
        <span className="ls-permission-result-row__outcome">· {unknownReasonLabel}</span>
      )}
    </div>
  );
}

function DriverChangeRow({
  item,
}: {
  item: Extract<TimelineItem, { kind: "driver" }>;
}) {
  const t = useT();
  return (
    <div className="ls-driver-change-row">
      <DesktopIcon name="terminal" size="xs" />
      <span>
        {item.driver === "desktop"
          ? t("desktop.timeline.driverDesktop")
          : item.driver === "remote"
            ? t("desktop.timeline.driverRemote")
            : t("desktop.timeline.driverReleased")}
      </span>
    </div>
  );
}

function TurnEndRow({
  item,
}: {
  item: Extract<TimelineItem, { kind: "turn-end" }>;
}) {
  const copy = useSessionCopy();
  const label =
    item.stopReason === "cancelled"
      ? copy.turnCancelled
      : item.stopReason === "max_tokens"
        ? copy.turnMaxTokens
        : item.stopReason === "refusal"
          ? copy.turnRefusal
          : item.stopReason === "max_turn_requests"
            ? copy.turnMaxRequests
            : undefined;
  if (!label) return null;
  return (
    <div className="ls-turn-end-row" role="status">
      <span>{label}</span>
    </div>
  );
}

function LiveTurnRow({
  view,
  pendingLabel,
  asking = false,
  onCancel,
}: {
  view: SessionView;
  /** Before the turn starts: what this device's send is doing (`promptProgress`). */
  pendingLabel?: string;
  /** The agent asked something it does not wait for: the person's answer is what is pending. */
  asking?: boolean;
  onCancel?: () => void;
}) {
  const { locale, t } = useI18n();
  const copy = useSessionCopy();
  const activity = useMemo(() => liveActivity(view, locale), [locale, view]);
  const mode = useMemo(() => liveTurnMode(view), [view]);
  const [now, setNow] = useState(() => Date.now());
  // The shared activity model words its three fixed states in Chinese; a tool's own running
  // text passes through as the agent reported it.
  const waiting = !pendingLabel && (activity.waiting || asking);
  // The running call, the reply or the thought already shows itself as live in the timeline
  // above: saying it again here reads as two things running, so only the turn's time is left.
  const quiet = !pendingLabel && Boolean(activity.echo) && !waiting;
  const activityLabel = activity.waiting
    ? t(activity.question ? "desktop.timeline.waitingAnswer" : "desktop.timeline.waitingConfirm")
    : asking
      ? t("desktop.timeline.waitingAnswer")
      : quiet
        ? copy.turnElapsed
        : activity.label;

  const windowVisible = useWindowVisible();
  useEffect(() => {
    if (!activity.startedAt || !windowVisible) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [activity.startedAt, windowVisible]);

  const elapsedMs = activity.startedAt ? Math.max(0, now - activity.startedAt) : 0;

  return (
    <div className="ls-live-row" role="status" data-quiet={quiet ? "true" : undefined}>
      {quiet ? null : <StatusDot tone={waiting ? "waiting" : "running"} />}
      {mode && !pendingLabel && <span className="ls-live-mode">{turnModeLabel(mode, locale)}</span>}
      <span className="ls-live-label">{pendingLabel ?? activityLabel}</span>
      {!pendingLabel && elapsedMs >= ELAPSED_FROM && (
        <span className="ls-live-elapsed">{formatDurationMs(elapsedMs)}</span>
      )}
      {onCancel && (
        <button
          type="button"
          className="ls-live-stop-btn"
          onClick={onCancel}
        >
          {t("desktop.composer.stop")}
        </button>
      )}
    </div>
  );
}
