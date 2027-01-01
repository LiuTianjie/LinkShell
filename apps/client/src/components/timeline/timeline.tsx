import { transcriptAdapter, type TranscriptMode, type TimelineItem } from "@linkshell/client-core";
import type { LegendListRef } from "@legendapp/list/react-native";
import { KeyboardAwareLegendList } from "@legendapp/list/keyboard";
import { useHeaderHeight } from "expo-router/react-navigation";
import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, AppState, Platform, Pressable, useColorScheme, View, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { Text } from "@/components/fixed-text";
import type { SharedValue } from "react-native-reanimated";
import { buildRowsCached, visible, type Row, type RowBuildCache } from "@/lib/timeline-rows";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { type } from "@/theme/type";
import { Icon } from "../icon";
import { AgentMessage, DriverChange, ErrorCard, Notice, PermissionResult, PlanCard, Thought, TimeSeparator, TurnEnd, UserMessage } from "./items";
import { StepsSummary, TurnWorkSummary } from "./steps";
import { Transcript } from "./context";
import { GLYPH, ToolCall } from "./tool-call";
import { RowBoundary } from "./row-boundary";
import { FloatingComputerUse } from "../computer-use-preview";
import { TopFade } from "../top-fade";
import { computerUseTopInset } from "@/lib/computer-use";
import type { TurnActivityState } from "@/lib/turn-activity";
import { TurnActivity } from "./turn-activity";

const MemoTurnActivity = memo(
  function MemoTurnActivity({ activity, onLayout }: { activity: TurnActivityState; onLayout: () => void }) {
    return (
      <View style={{ width: "100%", maxWidth: 820, alignSelf: "center" }}>
        <TurnActivity activity={activity} onLayout={onLayout} />
      </View>
    );
  },
  (prev, next) =>
    prev.onLayout === next.onLayout &&
    prev.activity.label === next.activity.label &&
    prev.activity.tone === next.activity.tone &&
    prev.activity.animated === next.activity.animated &&
    prev.activity.startedAt === next.activity.startedAt,
);

// A page of tool updates can fold into a single row. Aim for visible screens,
// but cap the extra pages on opening and per gesture even if none add height.
const EARLIER_SCREENS = 6;
const EARLIER_PAGES = 3;

/** History before what's shown, loaded a page at a time. */
interface EarlierHistory {
  loading: boolean;
  /** Keep the same header and scroll geometry in a hidden history tab. */
  paused?: boolean;
  /** Adds one page above; false when it couldn't. */
  load: () => Promise<boolean>;
}

/**
 * The top of what's loaded. Scrolling near it loads the page above; the row
 * itself does the same on a tap, so a load that didn't start or failed never
 * leaves the user stuck. One height in both states, so the rows below stay put.
 */
function EarlierRow({ loading, onPress }: { loading: boolean; onPress: () => void }) {
  const { pick } = useLocale();
  const copy = {
    loading: pick({ zh: "正在加载更早的消息", en: "Loading earlier messages", ja: "以前のメッセージを読み込み中" }),
    load: pick({ zh: "加载更早的消息", en: "Load earlier messages", ja: "以前のメッセージを読み込む" }),
  };
  return (
    <Pressable
      disabled={loading}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={loading ? copy.loading : copy.load}
      style={({ pressed }) => ({ height: 44, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 7, opacity: pressed ? 0.6 : 1 })}
    >
      {loading ? (
        <ActivityIndicator size="small" color={colors.tertiaryLabel} style={{ transform: [{ scale: 0.75 }], width: 13, height: 13 }} />
      ) : (
        <Icon sf="arrow.up" md="arrow_upward" size={12} color={colors.secondaryLabel} weight="medium" />
      )}
      <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{loading ? `${copy.loading}…` : copy.load}</Text>
    </Pressable>
  );
}

interface TimelineProps {
  agent?: string;
  mode?: TranscriptMode;
  items: TimelineItem[];
  turnBreaks?: readonly string[];
  turnDurations?: Readonly<Record<string, number>>;
  computerPreview?: boolean;
  previewHeaderConsumed?: boolean;
  planId?: string;
  turnActive: boolean;
  activity?: TurnActivityState;
  composerInset: SharedValue<number>;
  keyboardOffset: number;
  onFailedMessage: (item: Extract<TimelineItem, { kind: "user" }>) => void;
  onScroll?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  header?: React.ReactElement | null;
  /** Set while the session has history before `items` that isn't loaded. */
  earlier?: EarlierHistory;
  /** Start at, and stick to, the newest row (chat). Off for lists read from the top. */
  anchorEnd?: boolean;
  /** Push rows shorter than the screen down to the bottom, against a composer. Defaults to `anchorEnd`. */
  alignEnd?: boolean;
  /** The height of a transparent bar over the list's top: rows are covered under it and fade out just below. */
  topFade?: number;
}

/** How far below the bar the rows fade in. */
const TOP_FADE_TAIL = 20;
/** The rule an opened fold's steps hang from runs under the middle of its glyph, which sits on the reading edge. */
const NESTED = { marginLeft: 6, paddingLeft: GLYPH + 8 - 6 - 1.5, borderLeftWidth: 1.5 } as const;

export interface TimelineRef {
  scrollToEnd: (params?: Parameters<LegendListRef["scrollToEnd"]>[0]) => void;
  scrollToIndex: (params: Parameters<LegendListRef["scrollToIndex"]>[0]) => void;
  scrollToItemId: (itemId: string, animated?: boolean) => void;
  /** Goes to the newest row and follows it again (the user just sent something). */
  followNow: () => void;
}

export const Timeline = forwardRef<TimelineRef, TimelineProps>(function Timeline(
  { items, agent, mode, turnBreaks, turnDurations, computerPreview = false, previewHeaderConsumed = false, planId, turnActive, activity, composerInset, keyboardOffset, onFailedMessage, onScroll, header, earlier, anchorEnd = true, alignEnd = anchorEnd, topFade },
  ref,
) {
  const headerHeight = useHeaderHeight();
  const scheme = useColorScheme();
  const lastInset = useRef<number | null>(null);
  const [previewInset, setPreviewInset] = useState<number | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = useCallback((key: string) => {
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);
  // Stick to the newest row. Row heights are estimated until drawn, so the
  // first jump to the end can land short on a long session; keep settling
  // there until the user scrolls away, and follow new rows while pinned.
  const list = useRef<LegendListRef>(null);
  const pinned = useRef(anchorEnd);
  // The native list and our tail updates must agree about following output.
  // Otherwise the list can pull a reader back down while the finger is up.
  const [follow, setFollow] = useState(anchorEnd);
  const dragging = useRef(false);
  const momentum = useRef(false);
  const gesture = useRef(0);
  const reported = useRef({ y: 0, height: 0 });
  const restored = useRef(0);

  // A page of earlier history goes in above the rows on screen, which must
  // stay where they are. The list does that by itself while the page lands
  // well above the screen. Near the top it can't be left to it: after a fling
  // the list rubber-bands there (and the bounce ends at the top, now the new
  // page's), and the rows at the seam change (a tool call that began in the
  // earlier page moves up into it, runs of steps fold differently). So a
  // page that arrives while the list still coasts near its top waits for it to
  // stop, and a page that goes in while the list is still is held in place
  // here, by a row that is on screen before and after.
  const adapter = transcriptAdapter(agent, mode);
  const shown = useRef(items);
  const seams = useRef(new Set<string>());
  const overdue = useRef(false);
  const [, redraw] = useState(0);
  const added = items.length > 0 && shown.current.length > 0 && items[0]!.id !== shown.current[0]!.id;
  const state = added ? list.current?.getState() : undefined;
  const coasting = (dragging.current || momentum.current) && !!state && reported.current.y < state.scrollLength;
  if (!added || !coasting || overdue.current) {
    const first = added ? shown.current.find(item => visible(item, adapter)) : undefined;
    if (first) seams.current.add(first.id);
    shown.current = items;
    overdue.current = false;
  }
  const waiting = shown.current !== items;
  const waitingRef = useRef(waiting);
  waitingRef.current = waiting;
  useEffect(() => {
    if (!waiting || dragging.current) return;
    const timer = setTimeout(() => {
      overdue.current = true;
      redraw((count) => count + 1);
    }, 1500);
    return () => clearTimeout(timer);
  }, [waiting]);
  const visibleItems = shown.current;
  const rowsCacheRef = useRef<RowBuildCache | null>(null);
  const rows = useMemo(() => {
    const next = buildRowsCached(rowsCacheRef.current, visibleItems, Date.now(), open, seams.current, turnActive, {
      agent,
      mode,
      turnBreaks,
      turnDurations,
    });
    rowsCacheRef.current = next;
    return next.rows;
  }, [visibleItems, open, turnActive, agent, mode, turnBreaks, turnDurations]);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  // A fold at a page boundary can consume the list's first anchor. Keep the
  // other visible keys as fallbacks. Let native anchoring finish first, and
  // never issue a correction across a new gesture or during deceleration.
  const anchor = useRef<{ gesture: number; offsets: Map<string, number> } | null>(null);
  if (added && !waiting && state && !pinned.current && !dragging.current && !momentum.current) {
    const offsets = new Map<string, number>();
    for (let i = Math.max(0, state.start); i <= state.end; i++) {
      const row: Row | undefined = state.data[i];
      if (row && row.type !== "time") offsets.set(row.key, state.positionAtIndex(i) - state.scroll);
    }
    anchor.current = { gesture: gesture.current, offsets };
  }
  useLayoutEffect(() => {
    const saved = anchor.current;
    if (!saved) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        anchor.current = null;
        if (gesture.current !== saved.gesture || pinned.current || dragging.current || momentum.current) return;
        const next = list.current?.getState();
        if (!next) return;
        for (const [key, offset] of saved.offsets) {
          const y = next.positionByKey(key);
          if (y === undefined) continue;
          const target = Math.max(0, y - offset);
          if (Math.abs(next.scroll - target) > 1) void list.current?.scrollToOffset({ offset: target, animated: false });
          break;
        }
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [rows]);
  const pendingScrollItemRef = useRef<{ id: string; animated: boolean } | null>(null);

  const scrollToItemId = useCallback((itemId: string, animated = true) => {
    const currentRows = rowsRef.current;
    const directIndex = currentRows.findIndex((row) => row.type === "item" && row.item.id === itemId);
    if (directIndex >= 0) {
      pendingScrollItemRef.current = null;
      pinned.current = false;
      void list.current?.scrollToIndex({ index: directIndex, animated, viewPosition: 0.2 });
      return;
    }
    const foldedSteps = currentRows.find((row): row is Extract<Row, { type: "steps" }> => row.type === "steps" && row.steps.some((step) => step.id === itemId));
    if (foldedSteps) {
      pendingScrollItemRef.current = { id: itemId, animated };
      pinned.current = false;
      setOpen((current) => {
        if (current.has(foldedSteps.key)) return current;
        const next = new Set(current);
        next.add(foldedSteps.key);
        return next;
      });
      return;
    }
    const foldedWork = currentRows.find((row): row is Extract<Row, { type: "work" }> => row.type === "work" && row.items.some((entry) => entry.id === itemId));
    if (foldedWork) {
      pendingScrollItemRef.current = { id: itemId, animated };
      pinned.current = false;
      setOpen((current) => {
        if (current.has(foldedWork.key)) return current;
        const next = new Set(current);
        next.add(foldedWork.key);
        return next;
      });
    }
  }, []);

  useEffect(() => {
    const pending = pendingScrollItemRef.current;
    if (!pending) return;
    const targetIndex = rows.findIndex((row) => row.type === "item" && row.item.id === pending.id);
    if (targetIndex < 0) {
      // After opening a folded `work` block, the target tool may sit inside an inner collapsed `steps` run.
      const nestedSteps = rows.find((row): row is Extract<Row, { type: "steps" }> => row.type === "steps" && !row.open && row.steps.some((step) => step.id === pending.id));
      if (nestedSteps) {
        setOpen((current) => {
          if (current.has(nestedSteps.key)) return current;
          const next = new Set(current);
          next.add(nestedSteps.key);
          return next;
        });
      }
      return;
    }
    pendingScrollItemRef.current = null;
    const frame = requestAnimationFrame(() => {
      void list.current?.scrollToIndex({ index: targetIndex, animated: pending.animated, viewPosition: 0.2 });
    });
    return () => cancelAnimationFrame(frame);
  }, [rows]);

  useImperativeHandle(
    ref,
    () => ({
      scrollToEnd: (params) => list.current?.scrollToEnd(params),
      scrollToIndex: (params) => list.current?.scrollToIndex(params),
      scrollToItemId,
      followNow: () => {
        pinned.current = true;
        setFollow(true);
        void list.current?.scrollToEnd({ animated: true });
      },
    }),
    [scrollToItemId],
  );

  const toEnd = useCallback(() => {
    if (anchorEnd && pinned.current && !dragging.current && !momentum.current) {
      void list.current?.scrollToEnd({ animated: false });
    }
  }, [anchorEnd]);
  // A column that gets narrower or wider (a pane opening beside it, a fold, a rotation) wraps every
  // row again: the end moves and the offset doesn't. A list that was at its end goes back there as
  // the rows are measured again; one the reader had scrolled away stays where they left it.
  const width = useRef(0);
  const repin = useRef<ReturnType<typeof setTimeout>[]>([]);
  const onLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const next = Math.round(event.nativeEvent.layout.width);
      const previous = width.current;
      width.current = next;
      if (!previous || previous === next) return;
      repin.current.forEach(clearTimeout);
      repin.current = [80, 400].map((ms) => setTimeout(toEnd, ms));
    },
    [toEnd],
  );
  useEffect(() => () => repin.current.forEach(clearTimeout), []);
  // Until that first settling is over, where the list is says nothing about where the user is.
  const settled = useRef(false);
  useEffect(() => {
    const timers = [60, 180, 400, 800, 1400].map((ms) => setTimeout(toEnd, ms));
    timers.push(setTimeout(() => (settled.current = true), 1500));
    return () => timers.forEach(clearTimeout);
  }, [toEnd]);

  // Only auto-scroll to end when the tail item changes or a turn starts — never
  // when toggling a StepsSummary ("运行 X 条命令") or prepending earlier history.
  const tailItem = visibleItems[visibleItems.length - 1];
  const activePlanId = turnActive ? planId : undefined;
  const liveNoticeId = turnActive && tailItem?.kind === "notice" ? tailItem.id : undefined;
  // LegendList follows content-size changes. A second scroll for every
  // token competes with that native anchor and interrupts drag gestures.
  const tailSignature = tailItem?.id;
  const prevTailSignature = useRef(tailSignature);
  const prevTurnActive = useRef(turnActive);
  useEffect(() => {
    const tailChanged = tailSignature !== prevTailSignature.current;
    const turnStarted = turnActive && !prevTurnActive.current;
    prevTailSignature.current = tailSignature;
    prevTurnActive.current = turnActive;
    if (!tailChanged && !turnStarted) return;
    const frame = requestAnimationFrame(toEnd);
    return () => cancelAnimationFrame(frame);
  }, [tailSignature, turnActive, toEnd]);

  // Each request needs the cursor from the previous page. Check the actual
  // distance again after that page has been folded and anchored.
  const earlierRef = useRef(earlier);
  earlierRef.current = earlier;
  const fetching = useRef(false);
  const prefetchScreens = useRef(EARLIER_SCREENS);
  const readingEarlier = useRef(false);
  const pagesLeft = useRef(EARLIER_PAGES);
  const mountedRef = useRef(true);
  const loadEarlierTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (loadEarlierTimerRef.current) {
        clearTimeout(loadEarlierTimerRef.current);
        loadEarlierTimerRef.current = null;
      }
      fetching.current = false;
    };
  }, []);
  const nearStart = useCallback((screens: number) => {
    const state = list.current?.getState();
    return !!state && state.scrollLength > 0 && state.scroll < state.scrollLength * screens;
  }, []);
  const loadEarlier = useCallback(
    (asked = false) => {
      const current = earlierRef.current;
      if (!mountedRef.current || !current || current.paused || current.loading || waitingRef.current) return;
      if (AppState.currentState !== "active") return;
      if (asked) {
        pagesLeft.current = EARLIER_PAGES;
        readingEarlier.current = true;
        if (loadEarlierTimerRef.current) {
          clearTimeout(loadEarlierTimerRef.current);
          loadEarlierTimerRef.current = null;
          fetching.current = false;
        }
      }
      if (fetching.current || !pagesLeft.current || (!asked && !settled.current)) return;
      pagesLeft.current--;
      fetching.current = true;
      const started = Date.now();
      void current.load().catch(() => false).then((landed) => {
        if (!mountedRef.current) return;
        if (!landed) {
          // A new drag or an explicit tap can retry a failed page.
          pagesLeft.current = 0;
          fetching.current = false;
          return;
        }
        prefetchScreens.current = Math.min(10, EARLIER_SCREENS + Math.floor((Date.now() - started) / 500));
        const after = () => {
          if (!mountedRef.current) return;
          loadEarlierTimerRef.current = null;
          // Still waiting out a bounce: look again once it's in.
          if (waitingRef.current && earlierRef.current && !earlierRef.current.paused && AppState.currentState === "active") {
            loadEarlierTimerRef.current = setTimeout(after, 100);
            return;
          }
          fetching.current = false;
          if (readingEarlier.current && nearStart(prefetchScreens.current)) loadEarlier();
        };
        loadEarlierTimerRef.current = setTimeout(after, 100);
      });
    },
    [nearStart],
  );
  // Let the initial jumps to the tail finish before measuring. Once the
  // reader has taken control, their gestures alone drive further requests.
  const canLoadEarlier = !!earlier && !earlier.paused;
  useEffect(() => {
    if (!canLoadEarlier || gesture.current) return;
    const timer = setTimeout(() => {
      if (gesture.current || !pinned.current || !nearStart(EARLIER_SCREENS)) return;
      readingEarlier.current = true;
      loadEarlier();
    }, 1600);
    return () => clearTimeout(timer);
  }, [canLoadEarlier, loadEarlier, nearStart]);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement, contentInset } = event.nativeEvent;
      // Use the list's resolved inset: embedded conversations don't have a native header to clear.
      if (contentInset && lastInset.current !== Math.max(0, contentInset.top)) {
        lastInset.current = Math.max(0, contentInset.top);
        setPreviewInset(lastInset.current);
      }
      const fromEnd = contentSize.height + (contentInset?.bottom ?? 0) - (contentOffset.y + layoutMeasurement.height);
      // Android: opening a menu (a Modal over the screen) throws the list to its
      // top, as it did before there was earlier history to load. Nobody scrolled:
      // put it back where it was.
      const before = reported.current;
      if (
        Platform.OS === "android" &&
        settled.current &&
        !dragging.current &&
        !momentum.current &&
        contentOffset.y <= 0 &&
        before.y > 40 &&
        Date.now() - restored.current > 500
      ) {
        restored.current = Date.now();
        void list.current?.scrollToOffset({ offset: before.y, animated: false });
        return;
      }
      reported.current = { y: contentOffset.y, height: contentSize.height };
      if (dragging.current || momentum.current || (settled.current && fromEnd < 12)) {
        const next = fromEnd < 12;
        if (next !== pinned.current) {
          pinned.current = next;
          if (!dragging.current && !momentum.current) setFollow(next);
        }
      }
      // Only as the user scrolls there: a page can't be held in place while the system animates to the top.
      if (dragging.current || momentum.current) {
        // Ignore anchor corrections on prepend and the return from overscroll.
        const dy = contentOffset.y - before.y;
        if (dy < -1) readingEarlier.current = true;
        else if (dy > 1 && dragging.current && before.y >= -(contentInset?.top ?? 0) && contentSize.height <= before.height + 1) {
          readingEarlier.current = false;
        }
        if (readingEarlier.current && contentOffset.y < layoutMeasurement.height * prefetchScreens.current) loadEarlier();
      }
      onScroll?.(event);
    },
    [onScroll, loadEarlier],
  );
  // The user's scroll has come to rest: bring in a page that waited, and look whether the top is near.
  const onRest = useCallback(() => {
    setFollow(pinned.current);
    if (waitingRef.current) redraw((count) => count + 1);
    if (readingEarlier.current && nearStart(prefetchScreens.current)) loadEarlier();
  }, [loadEarlier, nearStart]);

  const renderItem = useCallback(
    ({ item: row }: { item: Row }) => {
      if (row.type === "time") {
        return (
          <View style={{ paddingTop: 22, paddingBottom: 2 }}>
            <TimeSeparator label={row.label} />
          </View>
        );
      }
      if (row.type === "work") {
        return (
          <View style={{ paddingHorizontal: 16, paddingTop: row.gap, width: "100%", maxWidth: 820, alignSelf: "center" }}>
            <RowBoundary row={row}>
              <TurnWorkSummary steps={row.steps} durationMs={row.durationMs} open={row.open} onToggle={() => toggle(row.key)} />
            </RowBoundary>
          </View>
        );
      }
      if (row.type === "steps") {
        const summary = (
          <RowBoundary row={row}>
            <StepsSummary steps={row.steps} open={row.open} onToggle={() => toggle(row.key)} />
          </RowBoundary>
        );
        if (row.nested) {
          return (
            <View style={{ paddingHorizontal: 16, width: "100%", maxWidth: 820, alignSelf: "center" }}>
              <View style={[NESTED, { paddingTop: row.gap, borderLeftColor: colors.separator }]}>{summary}</View>
            </View>
          );
        }
        return (
          <View style={{ paddingHorizontal: 16, paddingTop: row.gap, width: "100%", maxWidth: 820, alignSelf: "center" }}>
            {summary}
          </View>
        );
      }
      const item = row.item;
      let content: React.ReactNode;
      switch (item.kind) {
        case "user":
          content = <UserMessage item={item} onFailedPress={onFailedMessage} />;
          break;
        case "agent":
          content = <AgentMessage item={item} last={row.last} />;
          break;
        case "thought":
          content = <Thought item={item} />;
          break;
        case "tool":
          content = <ToolCall item={item} />;
          break;
        case "plan":
          content = <PlanCard item={item} active={item.id === activePlanId} />;
          break;
        case "notice":
          content = <Notice item={item} live={item.id === liveNoticeId} />;
          break;
        case "error":
          content = <ErrorCard item={item} />;
          break;
        case "turn-end":
          content = <TurnEnd item={item} />;
          break;
        case "driver":
          content = <DriverChange item={item} />;
          break;
        case "permission-result":
          content = <PermissionResult item={item} />;
          break;
      }
      // One row that can't render falls back in its own cell, keeping its key and its place in the list.
      content = <RowBoundary row={row}>{content}</RowBoundary>;
      // An opened fold's steps hang off it: indented under its glyph, along a rule, so it's clear where the run ends.
      if (row.nested) {
        return (
          <View style={{ paddingHorizontal: 16, width: "100%", maxWidth: 820, alignSelf: "center" }}>
            <View style={[NESTED, { paddingTop: row.gap, borderLeftColor: colors.separator }]}>{content}</View>
          </View>
        );
      }
      return <View style={{ paddingHorizontal: 16, paddingTop: row.gap, width: "100%", maxWidth: 820, alignSelf: "center" }}>{content}</View>;
    },
    [onFailedMessage, activePlanId, toggle, liveNoticeId],
  );

  const activityLabel = activity?.label;
  const activityTone = activity?.tone;
  const activityAnimated = activity?.animated;
  const activityStartedAt = activity?.startedAt;
  const listFooter = useMemo(
    () =>
      activityLabel !== undefined && activityTone !== undefined && activityAnimated !== undefined ? (
        <MemoTurnActivity
          activity={{
            label: activityLabel,
            tone: activityTone,
            animated: activityAnimated,
            ...(activityStartedAt !== undefined ? { startedAt: activityStartedAt } : {}),
          }}
          onLayout={toEnd}
        />
      ) : null,
    [activityLabel, activityTone, activityAnimated, activityStartedAt, toEnd],
  );

  return (
    <View onLayout={onLayout} style={{ flex: 1 }}>
    <Transcript.Provider value={adapter}>
    <KeyboardAwareLegendList
      ref={list}
      data={rows}
      keyExtractor={(row) => row.key}
      getItemType={(row) => (row.type === "item" ? row.item.kind : row.type)}
      renderItem={renderItem}
      extraData={Platform.OS === "android" ? `${turnActive}:${scheme ?? ""}` : turnActive}
      estimatedItemSize={56}
      recycleItems
      alignItemsAtEnd={alignEnd}
      initialScrollAtEnd={anchorEnd}
      maintainScrollAtEnd={anchorEnd && follow}
      maintainScrollAtEndThreshold={0.03}
      maintainVisibleContentPosition
      keyboardLiftBehavior="whenAtEnd"
      keyboardOffset={keyboardOffset}
      contentInsetEndAdjustment={composerInset}
      contentInsetAdjustmentBehavior="automatic"
      keyboardDismissMode="interactive"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingTop: previewHeaderConsumed ? 8 : 0, paddingBottom: 12 }}
      ListFooterComponent={listFooter}
      ListHeaderComponent={
        earlier ? (
          <>
            {header}
            <EarlierRow
              loading={earlier.loading}
              onPress={() => {
                haptics.selection();
                loadEarlier(true);
              }}
            />
          </>
        ) : (
          header
        )
      }
      onScroll={handleScroll}
      onScrollBeginDrag={() => {
        gesture.current++;
        pagesLeft.current = EARLIER_PAGES;
        readingEarlier.current = false;
        dragging.current = true;
        momentum.current = false;
        settled.current = true;
        setFollow(false);
      }}
      onScrollEndDrag={() => {
        dragging.current = false;
        // iOS announces deceleration just after finger-up. Inserting at
        // that seam moves the bounce target to the top of the older page.
        requestAnimationFrame(() => {
          if (mountedRef.current && !dragging.current && !momentum.current) onRest();
        });
      }}
      onMomentumScrollBegin={() => {
        momentum.current = true;
        setFollow(false);
      }}
      onMomentumScrollEnd={() => {
        dragging.current = false;
        momentum.current = false;
        onRest();
      }}
      // iOS, after a tap on the status bar has brought the list to its top.
      onScrollToTop={() => loadEarlier(true)}
      scrollEventThrottle={32}
      style={{ flex: 1 }}
    />
    </Transcript.Provider>
    {topFade ? <TopFade height={topFade + TOP_FADE_TAIL} solid={topFade / (topFade + TOP_FADE_TAIL)} /> : null}
    {computerPreview ? <FloatingComputerUse top={computerUseTopInset(Platform.OS, headerHeight, previewInset, previewHeaderConsumed)} /> : null}
    </View>
  );
});
