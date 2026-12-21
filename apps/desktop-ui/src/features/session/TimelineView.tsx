import {
  memo,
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
  isImageResource,
  isQuietTool,
  liveActivity,
  openWrapUp,
  permissionOutcomeOf,
  presentError,
  proposedPlan,
  questionReplies,
  reconnectLabel,
  reconnectOf,
  startedSession,
  t as translateCore,
  tallySteps,
  toolAction,
  toolCommand,
  toolLabel,
  toolLabelParts,
  toolOutcome,
  toolOutput,
  toolPath,
  userEventLabel,
  userMessageText,
  userMessageView,
  wrapUpOf,
  type SessionView,
  type Step,
  type TimelineItem,
  type ToolItem,
  type TurnTimelineRow,
} from "@linkshell/client-core";
import type { ContentBlock, SessionSummary } from "@linkshell/wire";
import {
  changeStat,
  reportDesktopError,
  routerStore,
  sessionTitle,
  useI18n,
  useT,
  type Connection,
} from "@/core";
import { DesktopIcon, SubagentGlyph } from "@/icons";
import {
  Badge,
  Button,
  CollapsibleLog,
  CopyButton,
  IconButton,
  StatusDot,
  Tooltip,
} from "@/primitives";
import { ApprovalCard, AsyncQuestionsBar } from "./ApprovalQuestionCards";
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
  describeActionError,
  desktopTimelineItems,
  formatTimelineClock,
  openFileInInspector,
  reportOnFailure,
  resolveFileHrefTarget,
  sessionKeyOf,
  summarizeSubagentActivity,
  timelineItemMatchesQuery,
  useClientSelector,
  useSessionCopy,
  useSessionUi,
  useTransientActionError,
} from "./session-helpers";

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

const FOLLOW_DISTANCE_PX = 72;
/** Prefetch earlier history ahead of the reader so scrolling up rarely hits the top edge. */
const EARLIER_PREFETCH_MIN_PX = 400;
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
/** Windowed virtualization bounds: keep DOM & React Fibers O(viewport) on 1,000+ turn sessions. */
const VIRTUALIZE_MIN_ENTRIES = 48;
const VIRTUALIZE_OVERSCAN_PX = 1200;
const VIRTUALIZE_TAIL_PIN = 10;
const VIRTUALIZE_GAP_PX = 8;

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

function subagentStatusOf(item: ToolItem): {
  state: "running" | "paused" | "stopped" | "unknown" | "failed" | "completed";
  isRunning: boolean;
  isFailed: boolean;
} {
  const detail = item.detail?.type === "subagent" ? item.detail : undefined;
  const raw = detail?.workflow?.state ?? detail?.state;
  if (raw === "failed" || (!raw && item.status === "failed")) {
    return { state: "failed", isRunning: false, isFailed: true };
  }
  if (raw === "paused") return { state: "paused", isRunning: true, isFailed: false };
  if (raw === "stopped") return { state: "stopped", isRunning: false, isFailed: false };
  if (raw === "unknown") return { state: "unknown", isRunning: false, isFailed: false };
  if (raw === "running" || raw === "pending") {
    return { state: "running", isRunning: true, isFailed: false };
  }
  if (!raw && (item.status === "in_progress" || item.status === "pending" || item.sub?.turnActive === true)) {
    return { state: "running", isRunning: true, isFailed: false };
  }
  return { state: "completed", isRunning: false, isFailed: false };
}

function earlierPrefetchThreshold(scroller: HTMLDivElement, following: boolean): number {
  if (following) return EARLIER_FOLLOW_FILL_PX;
  return Math.max(EARLIER_PREFETCH_MIN_PX, scroller.clientHeight);
}

/** The first content row intersecting `[viewTop, viewBottom)` (rows stack, so a binary search finds it). */
function firstVisibleRow(track: HTMLElement, viewTop: number, viewBottom: number): Element | null {
  const rows = track.children;
  let low = 0;
  // Skip the top pagination sentinel and virtualizer spacers so prepended history keeps the first
  // real message anchored instead of locking scrollTop at 0.
  while (
    low < rows.length &&
    (rows[low]!.classList.contains("ls-timeline-earlier") ||
      rows[low]!.classList.contains("ls-timeline-spacer"))
  ) {
    low += 1;
  }
  let high = rows.length - 1;
  while (high >= low && rows[high]!.classList.contains("ls-timeline-spacer")) {
    high -= 1;
  }
  let found: Element | null = null;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const row = rows[middle]!;
    if (row.getBoundingClientRect().bottom > viewTop) {
      found = row;
      high = middle - 1;
    } else {
      low = middle + 1;
    }
  }
  // When scrolling jumped into a spacer above all mounted rows, do not anchor onto an off-screen
  // row below the viewport.
  if (found && viewBottom > viewTop && found.getBoundingClientRect().top >= viewBottom) {
    return null;
  }
  return found;
}

type DisplayEntry =
  | { kind: "time"; key: string; label: string }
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

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  // Whether the newest message stays in view: only the person's own scrolling changes it.
  const followRef = useRef(true);
  // The scrollTop this component last wrote, so its own scroll events aren't read as the person's.
  const expectedTopRef = useRef<number | null>(null);
  // Last observed scrollTop so handleScroll can tell upward scrolling / height-shrink clamping
  // apart from intentional downward scrolling back to the bottom.
  const lastScrollTopRef = useRef(0);
  // Reading back, the row at the top keeps its place when anything above it changes height
  // (a page of earlier history, an image loading, steps opening). Anchored in content coordinates
  // (`contentTop = rect.top - viewTop + scrollTop`) so async ResizeObserver passes never undo
  // concurrent trackpad/wheel scrolling.
  const anchorRef = useRef<{
    node: Element;
    entryKey: string | null;
    contentTop: number;
    viewportOffset: number;
    fromBottom: number;
  } | null>(null);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const isAtBottomRef = useRef(true);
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
  const heightCacheRef = useRef(new Map<string, number>());
  const [heightVersion, setHeightVersion] = useState(0);
  const [viewportMetrics, setViewportMetrics] = useState<{ scrollTop: number; clientHeight: number }>({
    scrollTop: 0,
    clientHeight: 0,
  });
  const [pinnedEntryIndex, setPinnedEntryIndex] = useState<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);

  const markAtBottom = useCallback((value: boolean) => {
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

  const orderedItems = useMemo(
    () => desktopTimelineItems(cardsAtTurnEnd(view.items, view.turnBreaks), workflows, subagents),
    [subagents, view.items, view.turnBreaks, workflows],
  );

  const openWrapUpId = useMemo(() => openWrapUp(view.items), [view.items]);
  const showItemQuestions = session.asyncQuestions === undefined;
  const turnActive = view.turnActive || session.state === "running";

  const foldOptions = useMemo(
    () => ({
      turnBreaks: view.turnBreaks,
      agent: session.agent,
      turnDurations: view.turnDurations,
      turnActive,
      seams,
    }),
    [seams, session.agent, turnActive, view.turnBreaks, view.turnDurations],
  );

  // A search opens any folded turn-work block or step run that holds a match.
  const effectiveOpenSteps = useMemo(() => {
    if (!lowerSearchQuery) return openStepKeys;
    const matches = (item: TimelineItem) => timelineItemMatchesQuery(item, lowerSearchQuery);
    let expanded: Set<string> | undefined;
    for (const row of foldTurnTimeline(orderedItems, openStepKeys, foldOptions)) {
      if (row.type === "work" && !openStepKeys.has(row.key) && row.items.some(matches)) {
        expanded ??= new Set(openStepKeys);
        expanded.add(row.key);
      } else if (row.type === "steps" && !openStepKeys.has(row.key) && row.steps.some(matches)) {
        expanded ??= new Set(openStepKeys);
        expanded.add(row.key);
      }
    }
    if (expanded) {
      // Second pass opens any inner step runs revealed after opening a collapsed turn-work block.
      for (const row of foldTurnTimeline(orderedItems, expanded, foldOptions)) {
        if (row.type === "steps" && !expanded.has(row.key) && row.steps.some(matches)) {
          expanded.add(row.key);
        }
      }
    }
    return expanded ?? openStepKeys;
  }, [foldOptions, lowerSearchQuery, openStepKeys, orderedItems]);

  const rows = useMemo(
    () => foldTurnTimeline(orderedItems, effectiveOpenSteps, foldOptions),
    [effectiveOpenSteps, foldOptions, orderedItems],
  );

  // Group consecutive nested rows (under an expanded work/steps toggle) and consecutive top-level
  // subagent spawns (parallel workers), and insert quiet clock dividers on >15m turn gaps.
  const displayEntries = useMemo<DisplayEntry[]>(() => {
    const entries: DisplayEntry[] = [];
    let nestedGroup: { row: TurnTimelineRow; index: number }[] = [];
    let subagentGroup: { item: ToolItem; index: number }[] = [];
    let previousTs = 0;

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

    rows.forEach((row, index) => {
      if ("nested" in row && row.nested) {
        flushSubagents();
        nestedGroup.push({ row, index });
        return;
      }
      flushNested();
      if (row.type === "item" && isSubagentSpawnItem(row.item)) {
        subagentGroup.push({ item: row.item, index });
        if (row.item.ts > 0) previousTs = row.item.ts;
        return;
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
          label: formatTimelineClock(
            row.item.ts,
            clockNowRef.current,
            locale,
            copy.yesterdayLabel,
          ),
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
    });
    flushNested();
    flushSubagents();
    return entries;
  }, [copy.yesterdayLabel, locale, rows]);

  const entryIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < displayEntries.length; i++) {
      map.set(displayEntryKey(displayEntries[i]!), i);
    }
    return map;
  }, [displayEntries]);

  // Cumulative estimated/measured offsets for O(viewport) windowed virtualization on long sessions.
  // Recomputes whenever `heightVersion` bumps so measured DOM heights stay aligned with scrollTop.
  const entryOffsets = useMemo(() => {
    const n = displayEntries.length;
    const offsets = new Float64Array(n + 1);
    const cache = heightCacheRef.current;
    for (let i = 0; i < n; i++) {
      const entry = displayEntries[i]!;
      const h = cache.get(displayEntryKey(entry)) ?? estimateDisplayEntryHeight(entry);
      if (h <= 0) {
        offsets[i + 1] = offsets[i]!;
      } else {
        offsets[i + 1] = offsets[i]! + h + (offsets[i]! > 0 ? VIRTUALIZE_GAP_PX : 0);
      }
    }
    return offsets;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `heightVersion` signals heightCacheRef updates.
  }, [displayEntries, heightVersion]);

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

    const topSpacerPx =
      startIdx > 0 && entryOffsets[startIdx]! > 0
        ? Math.max(0, Math.round(entryOffsets[startIdx]! - VIRTUALIZE_GAP_PX))
        : 0;
    const bottomSpacerPx =
      endIdx < n && totalHeight > entryOffsets[endIdx]!
        ? Math.max(0, Math.round(totalHeight - entryOffsets[endIdx]! - VIRTUALIZE_GAP_PX))
        : 0;
    return { startIdx, endIdx, topSpacerPx, bottomSpacerPx };
  }, [displayEntries.length, entryIndexByKey, entryOffsets, isVirtualized, pinnedEntryIndex, viewportMetrics]);

  const virtualWindowStartRef = useRef(virtualWindow.startIdx);
  virtualWindowStartRef.current = virtualWindow.startIdx;

  const measureVisibleEntries = useCallback((): boolean => {
    const track = trackRef.current;
    if (!track) return false;
    const cache = heightCacheRef.current;
    const children = track.children;
    const entryEls: HTMLElement[] = [];
    for (let i = 0; i < children.length; i++) {
      const el = children[i] as HTMLElement;
      if (el.dataset.entryKey) entryEls.push(el);
    }
    let changed = false;
    for (let i = 0; i < entryEls.length; i++) {
      const el = entryEls[i]!;
      const key = el.dataset.entryKey!;
      let measured = el.offsetHeight;
      if (i + 1 < entryEls.length) {
        const curTop = el.getBoundingClientRect().top;
        const nextTop = entryEls[i + 1]!.getBoundingClientRect().top;
        const slotAdvance = Math.round(nextTop - curTop - VIRTUALIZE_GAP_PX);
        if (slotAdvance > 0) measured = slotAdvance;
      }
      if (measured <= 0) continue;
      const prev = cache.get(key);
      if (prev === undefined || Math.abs(prev - measured) >= 2) {
        cache.set(key, measured);
        changed = true;
      }
    }
    return changed;
  }, []);

  const syncViewportMetrics = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const nextTop = Math.round(scroller.scrollTop / 64) * 64;
    const nextHeight = scroller.clientHeight;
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
      entryKey: node instanceof HTMLElement ? (node.dataset.entryKey ?? null) : null,
      contentTop: viewportOffset + scroller.scrollTop,
      viewportOffset,
      fromBottom: scroller.scrollHeight - scroller.scrollTop,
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

  /** After any change of height: back to the newest message, or the top row where it was. */
  const settle = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const heightsChanged = measureVisibleEntries();
    if (followRef.current) {
      const before = scroller.scrollTop;
      writeScrollTop(scroller, scroller.scrollHeight);
      anchorRef.current = null;
      if (isVirtualizedRef.current && (heightsChanged || Math.abs(scroller.scrollTop - before) >= 64)) {
        if (heightsChanged) setHeightVersion((v) => v + 1);
        syncViewportMetrics();
      }
      return;
    }
    const anchor = anchorRef.current;
    let adjusted = false;
    if (anchor) {
      const viewTop = scroller.getBoundingClientRect().top;
      if (anchor.node.isConnected) {
        // Measure only true DOM layout shift in content coordinates so concurrent user scrolling
        // is never undone when ResizeObserver fires before the scroll event.
        const currentContentTop = anchor.node.getBoundingClientRect().top - viewTop + scroller.scrollTop;
        const layoutDelta = currentContentTop - anchor.contentTop;
        if (Math.abs(layoutDelta) >= 0.5) {
          writeScrollTop(scroller, scroller.scrollTop + layoutDelta);
          adjusted = true;
        }
      } else if (!isVirtualizedRef.current) {
        // Non-virtualized fallback when a folded step run regroups and replaces the DOM node.
        // Never run while virtualized: spacer/window swaps change `scrollHeight` and would
        // teleport the reader back toward the bottom.
        const moved = scroller.scrollHeight - scroller.scrollTop - anchor.fromBottom;
        if (Math.abs(moved) >= 0.5) {
          writeScrollTop(scroller, scroller.scrollTop + moved);
          adjusted = true;
        }
      }
    }
    const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    markAtBottom(distance < FOLLOW_DISTANCE_PX);
    if (adjusted || !anchor || !anchor.node.isConnected) {
      noteAnchor();
    }
    if (isVirtualizedRef.current && (heightsChanged || adjusted)) {
      if (heightsChanged) setHeightVersion((v) => v + 1);
      syncViewportMetrics();
    }
  }, [markAtBottom, measureVisibleEntries, noteAnchor, syncViewportMetrics, writeScrollTop]);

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

  // Sending goes back to the newest message even after reading back (the web client's `sentId`).
  useLayoutEffect(() => {
    if (!ui.followNonce) return;
    followRef.current = true;
    anchorRef.current = null;
    markAtBottom(true);
    settle();
  }, [markAtBottom, settle, ui.followNonce]);

  useEffect(() => {
    fetchingEarlierRef.current = false;
    stalledAtRef.current = null;
    followAutoFillCountRef.current = 0;
    heightCacheRef.current.clear();
    setHeightVersion(0);
    setPinnedEntryIndex(null);
    setSeams(new Set());
  }, [session.id]);

  useEffect(
    () => () => {
      if (scrollRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(scrollRafRef.current);
      }
    },
    [],
  );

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
    (options?: { allowStalledRetry?: boolean; requireLayout?: boolean }) => {
      const scroller = scrollerRef.current;
      if (!scroller) return;
      if (options?.requireLayout && scroller.clientHeight <= 0) return;
      if (view.startSeq <= 0 || !online || !ready || loadingEarlier || fetchingEarlierRef.current) {
        return;
      }
      const threshold = earlierPrefetchThreshold(scroller, followRef.current);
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

  // Growing the viewport (e.g. maximizing the window) updates virtualizer metrics and can bring
  // the top edge into the prefetch zone. Mounted once per session (zero 60 Hz teardown/recreate).
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    syncViewportMetrics();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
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
      (row) => row.type === "steps" && row.steps.some((step) => step.id === itemId),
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
      if (isVirtualized) {
        const entryIdx = displayEntries.findIndex((entry) => entryContainsItemId(entry, itemId));
        if (entryIdx >= 0 && pinnedEntryIndex !== entryIdx) {
          followRef.current = false;
          anchorRef.current = null;
          markAtBottom(false);
          const approxTop = Math.max(0, entryOffsets[entryIdx]! - scroller.clientHeight * 0.35);
          writeScrollTop(scroller, approxTop);
          setPinnedEntryIndex(entryIdx);
          syncViewportMetrics();
        }
      }
      return;
    }
    pendingJumpRef.current = null;
    followRef.current = false;
    markAtBottom(false);
    if (typeof target.scrollIntoView === "function") {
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
    syncViewportMetrics,
    ui.scrollNonce,
    writeScrollTop,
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
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = currentTop;
    const scrolledUp = currentTop < prevTop - 0.5;
    const scrolledDown = currentTop > prevTop + 0.5;
    const distance = scroller.scrollHeight - currentTop - scroller.clientHeight;
    const nearBottom = distance < FOLLOW_DISTANCE_PX;
    // Only re-engage bottom-following when the reader actually scrolls down into the bottom zone;
    // gentle upward wheel ticks (<72px) or scrollHeight shrinkage clamping must never yank back down.
    if (scrolledUp || !nearBottom) {
      followRef.current = false;
    } else if (scrolledDown && nearBottom) {
      followRef.current = true;
    }
    if (!followRef.current) followAutoFillCountRef.current = 0;
    markAtBottom(followRef.current || nearBottom);
    noteAnchor();
    maybeAutoLoadEarlier();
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
    const scroller = scrollerRef.current;
    if (scroller && scroller.scrollHeight <= scroller.clientHeight + 1) return;
    followAutoFillCountRef.current = 0;
    if (!followRef.current) return;
    followRef.current = false;
    noteAnchor();
  };

  const scrollToBottom = () => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    followRef.current = true;
    anchorRef.current = null;
    markAtBottom(true);
    // Instant: a smooth scroll's own intermediate events would read as reading back.
    writeScrollTop(scroller, scroller.scrollHeight);
    if (displayEntries.length >= VIRTUALIZE_MIN_ENTRIES) {
      syncViewportMetrics();
    }
  };

  const historicalCutoff = Math.max(0, rows.length - 16);
  // When JS virtualization is active, mounted rows are already bounded to the viewport window;
  // disable CSS `content-visibility: auto` so offscreen overscan rows report their true heights
  // instead of collapsing to 72px and poisoning `heightCacheRef`.
  const allowHistoricalCV = !isVirtualized && !lowerSearchQuery;
  const showLiveRow = turnActive || promptPhase !== undefined;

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
    return (
      <TimelineItemRow
        key={row.item.id}
        entryKey={entryKey}
        item={row.item}
        historical={isHistorical && !itemSearchQuery}
        compact={nested}
        online={online}
        isSubagentTabOpen={activeSubagentId === row.item.id}
        connection={connection}
        sessionId={session.id}
        cwd={session.cwd}
        sessionKey={sessionKey}
        searchQuery={itemSearchQuery}
        isTurnActive={row.item.kind === "notice" && turnActive}
        showItemQuestions={showItemQuestions}
        wrapUpOpen={row.item.id === openWrapUpId}
        onOpenImage={openImage}
      />
    );
  };

  return (
    <>
      <div className="ls-timeline-stage">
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
              <div className="ls-timeline-empty" role="status">
                {ready ? (
                  copy.emptyTimeline
                ) : (
                  <>
                    <DesktopIcon name="spinner" size="sm" />
                    <span>{copy.loadingHistory}</span>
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
                  return (
                    <div
                      key={entry.key}
                      data-entry-key={key}
                      className="ls-timeline-item ls-timeline-time-sep"
                      data-row-kind="time"
                    >
                      <span>{entry.label}</span>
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
              tabIndex={isAtBottom ? -1 : undefined}
              onClick={scrollToBottom}
            >
              <DesktopIcon name="arrow-down" size="xs" />
              <span>{t("desktop.timeline.jumpToBottom")}</span>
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
    </>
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
    const summary = useMemo(() => describeTurnWork(steps, durationMs), [durationMs, steps]);

    return (
      <div
        className="ls-timeline-item"
        data-entry-key={entryKey}
        data-row-kind="work"
        data-historical={historical ? "true" : undefined}
      >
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
    const tally = useMemo(() => tallySteps(steps), [steps]);
    const summaryText = useMemo(() => describeSteps(tally), [tally]);
    const failureNote = useMemo(() => describeFailures(tally), [tally]);
    const hasAgentFailure = tally.failedAgents > 0;

    return (
      <div
        className="ls-timeline-item"
        data-entry-key={entryKey}
        data-row-kind="tool"
        data-historical={historical ? "true" : undefined}
      >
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

/* ============================================================================
 * Individual Timeline Item Dispatcher
 * ============================================================================ */

interface TimelineItemRowProps {
  entryKey?: string;
  item: TimelineItem;
  historical: boolean;
  compact?: boolean;
  online: boolean;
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
  onOpenImage: (src: string, alt: string) => void;
}

const TimelineItemRow = memo(function TimelineItemRow({
  entryKey,
  item,
  historical,
  compact = false,
  online,
  isSubagentTabOpen,
  connection,
  sessionId,
  cwd,
  sessionKey,
  searchQuery,
  isTurnActive,
  showItemQuestions,
  wrapUpOpen,
  onOpenImage,
}: TimelineItemRowProps) {
  if (item.kind === "turn-end" && item.stopReason === "end_turn") return null;
  return (
    <div
      className="ls-timeline-item"
      data-entry-key={entryKey}
      data-turn-item-id={item.id}
      data-row-kind={rowKindOf(item)}
      data-historical={historical ? "true" : undefined}
    >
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
        <ThoughtTurnRow item={item} searchQuery={searchQuery} />
      )}
      {item.kind === "tool" && (
        <ToolCallRow
          item={item}
          compact={compact}
          online={online}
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
      {item.kind === "error" && <ErrorTurnCard item={item} />}
      {item.kind === "permission-result" && <PermissionResultRow item={item} />}
      {item.kind === "driver" && <DriverChangeRow item={item} />}
      {item.kind === "turn-end" && <TurnEndRow item={item} />}
    </div>
  );
});

/* ============================================================================
 * User Turn
 * ============================================================================ */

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

  const parsedView = useMemo(() => userMessageView(item.blocks), [item.blocks]);
  const rawText = useMemo(() => userMessageText(item.blocks), [item.blocks]);
  const replies = useMemo(
    () => (rawText ? questionReplies(rawText) : undefined),
    [rawText],
  );
  const imageBlocks = useMemo(
    () =>
      item.blocks.flatMap((b): Extract<ContentBlock, { type: "image" }>[] => {
        if (b.type === "image") return [b];
        if (b.type === "resource_link" && b.kind !== "skill" && isImageResource(b.uri, b.mimeType)) {
          return [{ type: "image", mimeType: b.mimeType || "image/*", uri: b.uri }];
        }
        return [];
      }),
    [item.blocks],
  );

  if (parsedView.hidden && imageBlocks.length === 0 && !item.agentMessages?.length) {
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

  return (
    <div className="ls-turn-user">
      <div className="ls-turn-user-bubble">
        {item.agentMessages && item.agentMessages.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: parsedView.text ? 8 : 0 }}>
            {item.agentMessages.map((mail, idx) => (
              <div key={idx} style={{ fontSize: 12, color: "var(--ls-fg-2)" }}>
                <strong style={{ color: "var(--ls-fg)" }}>{mail.sender}: </strong>
                {mail.summary || mail.body}
              </div>
            ))}
          </div>
        )}

        {replies && replies.length > 0 ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {replies.map((r, idx) => (
              <div key={idx} style={{ fontSize: 13 }}>
                <span style={{ color: "var(--ls-fg-3)" }}>{r.question}: </span>
                <strong style={{ fontWeight: 500 }}>{r.answer}</strong>
              </div>
            ))}
          </div>
        ) : (
          parsedView.text && (
            <MarkdownView
              text={parsedView.text}
              computerKey={connection.computer.key}
              connection={connection}
              sessionId={sessionId}
              cwd={cwd}
              searchQuery={searchQuery}
              onOpenImage={onOpenImage}
            />
          )
        )}

        {imageBlocks.length > 0 && (
          <div className="ls-user-images">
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
      </div>

      <div
        className="ls-turn-user-meta"
        data-always-visible={item.pending || item.failed ? "true" : undefined}
      >
        {item.pending && <span>{item.accepted ? copy.acceptedDelivery : copy.pendingDelivery}</span>}
        {item.failed && localClientId && (
          <>
            <span style={{ color: "var(--ls-fg-2)" }}>{copy.failedDelivery}</span>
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
          <>
            {parsedView.text && <CopyButton value={parsedView.text} />}
            <Tooltip content={copy.forkFromHere}>
              <IconButton
                icon="session-fork"
                size="icon-sm"
                label={copy.forkFromHere}
                disabled={!online}
                onClick={() => void handleForkHere()}
              />
            </Tooltip>
          </>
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

  if (!resolvedSrc) {
    return (
      <div
        className="ls-user-image-thumb"
        style={{
          width: 72,
          height: 72,
          display: "grid",
          placeItems: "center",
          background: "var(--ls-inset)",
          cursor: failed && hostTarget ? "pointer" : undefined,
        }}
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
  const cleaned = useMemo(() => cleanAgentHeartbeatText(item.text), [item.text]);
  const attachmentImages = useMemo(
    () =>
      (item.attachments ?? []).flatMap((b): Extract<ContentBlock, { type: "image" }>[] => {
        if (b.type === "image") return [b];
        if (b.type === "resource_link" && b.kind !== "skill" && isImageResource(b.uri, b.mimeType)) {
          return [{ type: "image", mimeType: b.mimeType || "image/*", uri: b.uri }];
        }
        return [];
      }),
    [item.attachments],
  );

  return (
    <div className="ls-turn-agent">
      {cleaned.text && (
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

      {attachmentImages.length > 0 && (
        <div className="ls-user-images">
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
        </div>
      )}
    </div>
  );
});

function ThoughtTurnRow({
  item,
  searchQuery,
}: {
  item: Extract<TimelineItem, { kind: "thought" }>;
  searchQuery: string;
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
        <MarkdownView text={item.text} streaming={item.streaming} searchQuery={searchQuery} />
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
      item.content.flatMap((c): Extract<ContentBlock, { type: "image" }>[] => {
        if (c.type !== "content") return [];
        if (c.content.type === "image") return [c.content];
        if (
          c.content.type === "resource_link" &&
          c.content.kind !== "skill" &&
          isImageResource(c.content.uri, c.content.mimeType)
        ) {
          return [{ type: "image", mimeType: c.content.mimeType || "image/*", uri: c.content.uri }];
        }
        return [];
      }),
    [item.content],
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
  const defaultOpen =
    (!compact && (diffChanges.length > 0 || Boolean(planMarkdown))) || Boolean(searchQuery);
  const [hasOpened, setHasOpened] = useState(defaultOpen);
  const [showAllOutput, setShowAllOutput] = useState(false);

  // Compaction / chapter markers render as sleek hairline dividers (matching Claude Desktop & mobile).
  if (action === "compaction") {
    return (
      <TimelineDivider
        label={compactionLabel(item)}
        busy={item.status === "in_progress"}
      />
    );
  }
  if (action === "chapter") {
    return (
      <TimelineDivider
        label={toolLabel(item).subject ?? copy.newChapter}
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
  if (isSubagentSpawnItem(item)) {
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

  const label = toolLabel(item);
  const parts = toolLabelParts(label);
  const outcome = toolOutcome(item);
  const cmd = toolCommand(item);
  const output = toolOutput(item);
  const path = toolPath(item);
  const note = exitNote(item);

  const hasBody =
    !isQuietTool(item) &&
    (Boolean(cmd) ||
      Boolean(output.trim()) ||
      Boolean(planMarkdown) ||
      diffChanges.length > 0 ||
      imageOutputs.length > 0);

  const summaryContent: ReactNode = (
    <span className="ls-tool-row-summary">
      {outcome === "running" ? (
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
    return <div className="ls-tool-row-inline">{summaryContent}</div>;
  }

  const shouldMountBody = hasOpened || defaultOpen || Boolean(searchQuery);
  const trimmedOutput = output.trim();
  const outputTail = (() => {
    if (!shouldMountBody || !trimmedOutput || diffChanges.length > 0) {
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
          {planMarkdown && (
            <MarkdownView
              text={planMarkdown}
              computerKey={connection.computer.key}
              connection={connection}
              sessionId={sessionId}
              cwd={cwd}
              searchQuery={searchQuery}
              onOpenImage={onOpenImage}
            />
          )}

          {diffChanges.map((change, idx) => (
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

          {trimmedOutput && diffChanges.length === 0 && (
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

          {note && <div className="ls-tool-exit-note">{note}</div>}
        </div>
      ) : null}
    </CollapsibleLog>
  );
}

/* ============================================================================
 * Subagent Group & Spawn Card (`<SubagentGlyph>` + Live Activity + Cancel)
 * ============================================================================ */

const SubagentGroupRow = memo(
  function SubagentGroupRow({
    entryKey,
    items,
    historical,
    online,
    activeSubagentId,
    searchQuery,
    connection,
    sessionId,
  }: {
    entryKey?: string;
    items: ToolItem[];
    historical: boolean;
    online: boolean;
    activeSubagentId: string | null;
    searchQuery: string;
    connection: Connection;
    sessionId: string;
  }) {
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
      <div
        className="ls-timeline-item ls-subagent-group"
        data-entry-key={entryKey}
        data-row-kind="subagent"
        data-historical={historical ? "true" : undefined}
      >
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
              <SubagentSpawnCard
                item={item}
                grouped
                online={online}
                isTabOpen={activeSubagentId === item.id}
                connection={connection}
                sessionId={sessionId}
              />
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
      </div>
    );
  },
  (prev, next) =>
    prev.entryKey === next.entryKey &&
    prev.historical === next.historical &&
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
    const copy = useSessionCopy();
    const [cancelling, setCancelling] = useState(false);

    const detail = item.detail?.type === "subagent" ? item.detail : undefined;
    const workflow = detail?.workflow;
    const status = subagentStatusOf(item);
    const canCancel = Boolean(status.isRunning && detail?.canCancel && detail?.nativeSessionId);
    const cleanedTitle = item.title
      ? item.title.replace(/^(?:Sub-?agent|Agent|Workflow)\s*[:：]\s*/i, "").trim()
      : "";
    const subagentTitle =
      workflow?.name ||
      detail?.name ||
      detail?.agentType ||
      (cleanedTitle && cleanedTitle !== "Sub-agent" ? cleanedTitle : "") ||
      copy.subagentFallback;

    const { activity, stepCount } = useMemo(
      () => summarizeSubagentActivity(item, copy),
      [copy, item],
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

function PlanTurnCard({
  item,
  connection,
  sessionId,
  cwd,
  searchQuery,
  onOpenImage,
}: {
  item: Extract<TimelineItem, { kind: "plan" }>;
  connection: Connection;
  sessionId: string;
  cwd: string;
  searchQuery: string;
  onOpenImage: (src: string, alt: string) => void;
}) {
  const copy = useSessionCopy();
  const completedCount = item.entries.filter((e) => e.status === "completed").length;

  return (
    <div className="ls-plan-card">
      <div className="ls-plan-header">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 600 }}>
          <DesktopIcon name="list-checks" size="sm" />
          <span>{item.title || copy.planLabel}</span>
        </span>
        {item.entries.length > 0 && (
          <Badge tone="neutral">
            {completedCount}/{item.entries.length}
          </Badge>
        )}
      </div>

      {item.entries.length > 0 && (
        <div className="ls-plan-entries">
          {item.entries.map((entry, idx) => (
            <div key={idx} className="ls-plan-entry" data-status={entry.status}>
              <DesktopIcon
                name={
                  entry.status === "completed"
                    ? "check-circle"
                    : entry.status === "in_progress"
                      ? "spinner"
                      : "clock"
                }
                size="xs"
              />
              <span>{entry.content}</span>
            </div>
          ))}
        </div>
      )}

      {item.markdown && (
        <div style={{ padding: "8px 14px 12px" }}>
          <MarkdownView
            text={item.markdown}
            computerKey={connection.computer.key}
            connection={connection}
            sessionId={sessionId}
            cwd={cwd}
            searchQuery={searchQuery}
            onOpenImage={onOpenImage}
          />
        </div>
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
  const wrap = useMemo(() => wrapUpOf(item), [item]);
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
  const started = useMemo(() => startedSession(item), [item]);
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
  const reconnect = reconnectOf(item.title, item.detail);
  if (reconnect) {
    return (
      <div className="ls-notice-card">
        {isTurnActive ? (
          <DesktopIcon name="spinner" size="xs" />
        ) : (
          <DesktopIcon name="check-circle" size="xs" />
        )}
        <span>{reconnectLabel(reconnect, isTurnActive)}</span>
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
        <div style={{ fontWeight: 500, color: "var(--ls-fg)" }}>{item.title}</div>
        {item.detail && <div>{item.detail}</div>}
      </div>
    </div>
  );
}

/** True Agent / Session Error Card (`--ls-danger` reserved strictly here and failed subagents). */
function ErrorTurnCard({
  item,
}: {
  item: Extract<TimelineItem, { kind: "error" }>;
}) {
  const copy = useSessionCopy();
  const [detailOpen, setDetailOpen] = useState(false);
  const presented = useMemo(() => presentError(item), [item]);
  return (
    <div className="ls-error-card" role="alert">
      <div className="ls-error-title">
        <DesktopIcon name="alert-circle" size="sm" />
        <span>{presented.title}</span>
      </div>
      {presented.hint && <div className="ls-error-hint">{presented.hint}</div>}
      {presented.detail && presented.detail !== presented.title && (
        <>
          <button
            type="button"
            className="ls-error-card__toggle"
            aria-expanded={detailOpen}
            onClick={() => setDetailOpen((v) => !v)}
          >
            {detailOpen ? copy.hideErrorDetails : copy.viewErrorDetails}
          </button>
          {detailOpen ? (
            <pre className="ls-tool-pre" tabIndex={0}>
              {presented.detail}
            </pre>
          ) : null}
        </>
      )}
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
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        fontSize: 12,
        color: "var(--ls-fg-3)",
      }}
    >
      <DesktopIcon name={iconName} size="xs" />
      <span>{item.title}</span>
      {item.optionName && <span>· {item.optionName}</span>}
      {outcome === "denied" && !item.optionName && (
        <span>· {t("desktop.timeline.declined")}</span>
      )}
      {outcome === "closed_unknown" && !item.optionName && (
        <span>· {unknownReasonLabel}</span>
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
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        fontSize: 12,
        color: "var(--ls-fg-3)",
      }}
    >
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
  const activity = useMemo(() => liveActivity(view), [view]);
  const [now, setNow] = useState(() => Date.now());
  // The shared activity model words its three fixed states in Chinese; a tool's own running
  // text passes through as the agent reported it.
  const waiting = !pendingLabel && (activity.waiting || asking);
  // The running call, the reply or the thought already shows itself as live in the timeline
  // above: saying it again here reads as two things running, so only the turn's time is left.
  const quiet = !pendingLabel && Boolean(activity.echo) && !waiting;
  const activityLabel = activity.waiting
    ? t("desktop.timeline.waitingConfirm")
    : asking
      ? t("desktop.timeline.waitingAnswer")
      : quiet
        ? copy.turnElapsed
        : activity.label === "思考中…"
          ? translateCore(locale, "session.thinking")
          : activity.label;

  useEffect(() => {
    if (!activity.startedAt) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [activity.startedAt]);

  const elapsedMs = activity.startedAt ? Math.max(0, now - activity.startedAt) : 0;

  return (
    <div className="ls-live-row" role="status" data-quiet={quiet ? "true" : undefined}>
      {quiet ? null : <StatusDot tone={waiting ? "waiting" : "running"} />}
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
