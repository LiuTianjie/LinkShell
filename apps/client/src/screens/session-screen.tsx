import type { AsyncQuestion, ContentBlock, QuestionAnswer, SessionConfigOption } from "@linkshell/wire";
import { ComputerPreviewVisible, setComputerPreviewMode, useComputerPreview } from "@/lib/use-computer-preview";
import { transcriptAdapter, transcriptCopy, type TranscriptMode, answeredQuestions, goalBar, subagentCounts, liveTurnMode, shownQueue, workflowIsLive, unchangedTimelinePrefix, type ClientState, type SessionView, type TimelineItem } from "@linkshell/client-core";
import * as Clipboard from "expo-clipboard";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { confirmDelete, renameSession, toggleArchived } from "@/lib/session-actions";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, AppState, type NativeScrollEvent, type NativeSyntheticEvent, Platform, Pressable, StyleSheet, useColorScheme, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { useKeyboardState, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, type SharedValue } from "react-native-reanimated";
import { useHeaderHeight, useIsFocused } from "expo-router/react-navigation";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { speakNativeText, stopNativeSpeaking } from "../../modules/link-layout";
import { AgentTile } from "@/components/agent-tile";
import { PadSessionHeader, type SessionPaneHeaderConfig } from "@/components/pad";
import { AsyncQuestionCard } from "@/components/async-question-card";
import { Composer } from "@/components/composer";
import { useConnectionBanner } from "@/components/connection-banner";
import { SessionNotices } from "@/components/session-notices";
import { SessionOutlineSheet } from "@/components/session-outline-sheet";
import { AgentInteractions } from "./acp-screen";
import { Glass } from "@/components/glass";
import { Icon } from "@/components/icon";
import { StatusDot } from "@/components/status";
import { ScrollableState } from "@/components/scrollable-state";
import { EmptyState, LoadingState, LockedComputer, WaitingForComputer } from "@/components/state-views";
import { rememberTerminalOrigin } from "@/lib/terminal-preferences";
import { TimelineSkeleton } from "@/components/timeline/skeleton";
import { Timeline, type TimelineRef } from "@/components/timeline/timeline";
import { TimelineComposerActions, TimelineFork, TimelineQuestions, TimelineSession, TimelineSide, TimelineWaiting, TimelineWrapUp } from "@/components/timeline/context";
import { SwarmLiveBar, openSwarmBoard } from "@/components/swarm/swarm-banner";
import {
  isCommuterTtsEnabled,
  setCommuterTtsEnabled,
  summarizeTurnForSpeech,
} from "@/lib/coding-ux";
import { quoteForSide } from "@/lib/side-quote";
import { LinkBase } from "@/lib/links";
import { describeActionError, useLocale } from "@/lib/locale";
import { headerBarMaterial } from "@/lib/bar-material";
import { isMcpAppsCapable } from "@/lib/mcp-app";
import { useActions, useClient, useConnection, useConnectionSettling, useConnectionStatus, useSessionSubscription } from "@/lib/client";
import { listComputers, useComputers } from "@/lib/computers";
import { sessionTitle } from "@/lib/describe";
import { baseName } from "@/lib/format";
import { haptics } from "@/lib/haptics";
import { BranchTag } from "@/components/branch-tag";
import { branchOf, useGitInfo } from "@/lib/worktree";
import { agentLook, tierCopy } from "@/theme/agents";
import { colors } from "@/theme/colors";
import { listLayout, radius, type } from "@/theme/type";
import { HeaderActions, useHeaderTitleWidth, type HeaderAction, type HeaderMenuItem } from "@/components/header-actions";
import { LiveWorkflowsBar } from "@/components/workflow";
import { deriveSessionItemsCached, type SessionDerivedCache } from "@/lib/timeline-rows";
import { SessionWorkspace, useSessionWorkspace, type Panel } from "@/components/session-workspace";
import { AdaptivePage, usePageInsets } from "@/components/adaptive-page";
import { hasSideToolbar } from "@/lib/home-layout";
import { useSessionFoldLayout } from "@/lib/session-fold-layout";
import { useIPadKeyboard } from "@/lib/use-ipad-keyboard";
import { COMPOSER_BOTTOM_GAP, COMPOSER_BOTTOM_PADDING, JUMP_TO_LATEST_HEIGHT, nextAtEnd } from "@/lib/composer-layout";
import { ContentHeight } from "@/lib/content-height";
import { addComposerQuote, requestComposerFocus, setComposerDraftText, transferComposerDraft, useHasComposerDraft } from "@/lib/use-composer-draft";
import { useSessionCommands } from "@/lib/use-session-commands";
import { useSwarmProbe } from "@/lib/use-swarm";
import { fadeEntering, fadeExiting } from "@/lib/motion";
import { showToast } from "@/lib/toast";
import { ComposerGoal } from "@/components/goal-card";
import { turnActivity } from "@/lib/turn-activity";

/** The outline is a list of turns, not a search; sub-agents are workers, not the Projects tab's stack. */
const OUTLINE_GLYPH = { sf: "list.bullet.indent", md: "toc" } as const;
const AGENTS_GLYPH = { sf: "person.2", md: "group" } as const;

const NO_ITEMS: TimelineItem[] = [];
const EMPTY_CONFIG: SessionConfigOption[] = [];
const EMPTY_SET = new Set<string>();
const EMPTY_MENU_ITEMS: HeaderMenuItem[] = [];

function ComputerPreviewProbe({
  sessionId,
  onState,
}: {
  sessionId: string;
  onState: (active: boolean, mode: "shown" | "collapsed" | "hidden") => void;
}) {
  const { frame, mode } = useComputerPreview(sessionId);
  const active = !!frame;
  useEffect(() => {
    onState(active, mode);
  }, [active, mode, onState]);
  return null;
}

function HeaderTitle({
  agent,
  title,
  subtitle,
  branch,
  ownBranch,
  live,
  actions,
}: {
  agent: string;
  title: string;
  subtitle: string;
  branch?: string;
  ownBranch?: boolean;
  live: boolean;
  actions: number;
}) {
  const maxWidth = useHeaderTitleWidth(actions);
  const content = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <AgentTile agent={agent} size={28} />
      <View style={{ flexShrink: 1 }}>
        <Text numberOfLines={1} style={[type.subhead, { fontWeight: "600", color: colors.label }]}>
          {title}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          {live ? <StatusDot /> : null}
          {/* Both shrink, the subtitle first; a rigid tag wrapper overflowed the header on Android with three or more buttons. */}
          <Text numberOfLines={1} style={[type.caption, { flexShrink: 2, fontWeight: "500", color: colors.secondaryLabel }]}>
            {subtitle}
          </Text>
          {branch ? (
            <View style={{ flexShrink: 1, minWidth: 0 }}>
              <BranchTag branch={branch} max={18} own={ownBranch} />
            </View>
          ) : null}
        </View>
      </View>
    </View>
  );
  return <View style={{ maxWidth }}>{content}</View>;
}

/** Sessions that have shown changes keep 改动 in the bar for this run: a shorter page of history must not swap the button back. */
const reviewable = new Set<string>();

/** Rows fade out over this much before they reach the floating pieces at the bottom. */
const BOTTOM_FADE = 12;
const BOTTOM_FADE_STEPS = 6;

/**
 * What is under and between the composer and its cards: the page, so a row scrolled there is not read
 * through the gaps or below the input. Strips of the page colour instead of a gradient: the colour is
 * the system's own and differs on an elevated iPad window, which a gradient's fixed stops would miss.
 */
function BottomBacking({ height }: { height: SharedValue<number> }) {
  const frame = useAnimatedStyle(() => ({ height: height.get() + BOTTOM_FADE }));
  return (
    <Animated.View pointerEvents="none" style={[{ position: "absolute", left: 0, right: 0, bottom: 0 }, frame]}>
      {Array.from({ length: BOTTOM_FADE_STEPS }, (_, index) => (
        <View key={index} style={{ height: BOTTOM_FADE / BOTTOM_FADE_STEPS, backgroundColor: colors.plain, opacity: (index + 1) / (BOTTOM_FADE_STEPS + 1) }} />
      ))}
      <View style={{ flex: 1, backgroundColor: colors.plain }} />
    </Animated.View>
  );
}

export function SessionScreen() {
  useColorScheme();
  const { id, panel, quickVoice, computerKey } = useLocalSearchParams<{
    id: string;
    panel?: string;
    quickVoice?: string;
    computerKey?: string;
  }>();
  const focused = useIsFocused();
  const { t } = useLocale();
  const { computer } = useConnection();
  const saved = useComputers((state) => state.saved);
  const live = useComputers((state) => state.live);
  const lanHosts = useComputers((state) => state.lanHosts);
  const hasTarget = !computerKey || listComputers({ saved, live, lanHosts }).some((entry) => entry.key === computerKey);
  const matchingComputer = !computerKey || computerKey === computer.key;
  useEffect(() => {
    if (focused && computerKey && hasTarget && !matchingComputer) {
      useComputers.getState().select(computerKey);
    }
  }, [focused, computerKey, hasTarget, matchingComputer]);
  const initialPanel: Panel | undefined =
    panel === "preview" || panel === "changes" || panel === "side" || panel === "terminal" || panel === "files"
      ? panel
      : undefined;
  if (computerKey && hasTarget && !matchingComputer) {
    return (
      <AdaptivePage surface="plain">
        <Stack.Screen options={{ title: "", headerTransparent: true, headerShadowVisible: false }} />
        <LoadingState label={t("common.loading")} />
      </AdaptivePage>
    );
  }
  return (
    <AdaptivePage surface="plain">
      <SessionWorkspace
        key={`${computer.key}:${id}`}
        sessionId={id}
        initialPanel={initialPanel}
      >
        <SessionContent sessionId={id} initialQuickVoice={quickVoice === "1"} />
      </SessionWorkspace>
    </AdaptivePage>
  );
}

// Only the timeline consumes the growing reply. Completion, changes elsewhere
// in the transcript and all other view fields still reach the screen immediately.
function replyChunkOnly(before: SessionView, after: SessionView): boolean {
  const n = before.items.length;
  const a = before.items[n - 1];
  const b = after.items[n - 1];
  if (after.items.length !== n || a?.kind !== "agent" || b?.kind !== "agent" ||
      !a.streaming || !b.streaming || a.id !== b.id || a.phase !== b.phase ||
      a.proposedPlan !== b.proposedPlan || a.attachments !== b.attachments ||
      a.questions !== b.questions || !unchangedTimelinePrefix(before.items, after.items, n - 1)) return false;
  const keys = Object.keys(before) as (keyof SessionView)[];
  return keys.length === Object.keys(after).length &&
    keys.every((k) => k === "lastSeq" || k === "items" || before[k] === after[k]);
}

function sessionProjection(id: string, active: boolean, outline: boolean) {
  let previous: SessionView | undefined;
  let shell: SessionView | undefined;
  let derived: SessionDerivedCache | null = null;
  function read(state: ClientState) {
    const view = state.views[id];
    if (!active && previous && view && state.status !== "locked") return;
    if (view !== previous) {
      if (!previous || !view || outline || !replyChunkOnly(previous, view)) shell = view;
      previous = view;
    }
  }
  return {
    view(state: ClientState) {
      read(state);
      return shell;
    },
    derived(state: ClientState) {
      read(state);
      derived = deriveSessionItemsCached(derived, previous?.items ?? NO_ITEMS, previous?.turnBreaks, state.workflows[id], state.subagents[id]);
      return derived;
    },
  };
}

function SessionTimeline({ projection, ...props }: Omit<React.ComponentProps<typeof Timeline>, "items"> & {
  projection: ReturnType<typeof sessionProjection>;
}) {
  const items = useClient((state) => projection.derived(state).timelineItems);
  return <Timeline {...props} items={items} />;
}

const SessionNavigation = memo(function SessionNavigation({ navigationTitle, ...title }: React.ComponentProps<typeof HeaderTitle> & {
  navigationTitle?: string;
}) {
  useColorScheme();
  return <Stack.Screen options={{
    scrollEdgeEffects: { top: "hidden" },
    ...(Platform.OS === "ios" ? headerBarMaterial()
      : { headerTransparent: false, headerStyle: { backgroundColor: colors.plain as string }, headerShadowVisible: false }),
    headerTintColor: colors.label as string,
    title: navigationTitle ?? title.title,
    headerTitle: Platform.OS === "ios" ? undefined : () => <HeaderTitle {...title} />,
  }} />;
});

export const SessionContent = memo(function SessionContent({
  sessionId: id,
  embedded = false,
  active = true,
  showConnectionBanner = true,
  navigation = !embedded,
  toolbarActions = [],
  suppressChangesAction = false,
  paneHeader,
  onOpenPanel,
  onOpenTerminal,
  onOpenFiles,
  onDismiss,
  panelsBeside = false,
  navigationTitle,
  consumedBottomInset = 0,
  initialQuickVoice = false,
}: {
  sessionId: string;
  embedded?: boolean;
  active?: boolean;
  /** A visible single-computer sidebar already presents the same connection actions. */
  showConnectionBanner?: boolean;
  navigation?: boolean;
  navigationTitle?: string;
  consumedBottomInset?: number;
  toolbarActions?: HeaderAction[];
  suppressChangesAction?: boolean;
  paneHeader?: SessionPaneHeaderConfig;
  onOpenPanel?: (panel: Panel) => void;
  onOpenTerminal?: () => void;
  onOpenFiles?: () => void;
  onDismiss?: () => void;
  panelsBeside?: boolean;
  initialQuickVoice?: boolean;
}) {
  const leaveSession = useCallback(() => {
    if (onDismiss) onDismiss();
    else if (!embedded) router.back();
  }, [onDismiss, embedded]);
  const workspace = useSessionWorkspace();
  const folded = useSessionFoldLayout();
  const { locale, speechLocale, t, pick } = useLocale();
  const reduced = useReducedMotion();
  const summary = useClient((state) => state.sessions[id]);
  const focused = useIsFocused() && active;
  const { computer, link, store } = useConnection();
  const [outlineOpen, setOutlineOpen] = useState(false);
  const projection = useMemo(() => sessionProjection(id, focused, outlineOpen), [id, focused, outlineOpen]);
  const view = useClient(projection.view);
  const sessionsSynced = useClient((state) => state.sessionsSynced);
  const ready = useClient((state) => !!state.ready[id]);
  const online = useClient((state) => state.status === "online");
  const linkStatus = useClient((state) => state.status);
  const opening = useClient((state) => !!state.open[id] && !state.ready[id]);
  const connecting = useConnectionStatus() === "connecting";
  const settling = useConnectionSettling();
  const loadingEarlier = useClient((state) => !!state.loadingEarlier[id]);
  const queueing = useClient((state) => state.queueing[id]);
  const promptProgress = useClient((state) => state.promptProgress[id]);
  const subagents = useClient((state) => state.subagents[id]);
  const workflows = useClient((state) => state.workflows[id]);
  const tasks = useClient((state) => state.tasks[id]);
  const taskCount = Object.keys(tasks ?? {}).length;
  const tasksRunning = Object.values(tasks ?? {}).filter((task) => task.state === "running").length;
  const subagentsListed = subagents?.length ?? 0;
  const hasWorkflows = Object.keys(workflows ?? {}).length > 0;
  // The host's tally: reloads the list when it moves. What is shown is counted from that list.
  const subagentsTotal = summary?.subagents?.total ?? 0;
  const hostSubagentsRunning = summary?.subagents?.running ?? 0;
  const rawItems = useClient((state) => state.views[id]?.items);
  const summarySubagents = summary?.subagents;
  const subagentsRunning = useMemo(
    () => subagentCounts(rawItems ? { items: rawItems } : undefined, subagents, summarySubagents).running,
    [rawItems, subagents, summarySubagents],
  );
  const hasSubagents = taskCount > 0 || (summary?.tasks?.total ?? 0) > 0 || hasWorkflows || subagentsTotal > 0 || subagentsListed > 0;
  const agentInfo = useClient((state) => state.machine?.agents.find((agent) => agent.id === summary?.agent));
  const sideCount = useClient((state) => state.sides[id]?.length ?? 0);
  const actions = useActions();
  const sideBeside = onOpenPanel ? panelsBeside : workspace?.split === true;
  const sideContextRef = useRef({ sideBeside, onOpenPanel, workspace });
  sideContextRef.current = { sideBeside, onOpenPanel, workspace };
  const openSide = useCallback(
    (sideId?: string) => {
      const { sideBeside: beside, onOpenPanel: openPanel, workspace: ws } = sideContextRef.current;
      if (beside && openPanel) openPanel("side");
      else if (beside) ws?.show("side");
      else router.push({ pathname: "/session/[id]/side", params: sideId ? { id, side: sideId } : { id } });
    },
    [id],
  );
  const permissions = view?.permissions;
  const waitingCallsKey = (permissions ?? [])
    .map((request) => request.toolCallId ?? "")
    .filter(Boolean)
    .join("\0");
  const waitingCalls = useMemo(
    () => (waitingCallsKey ? new Set(waitingCallsKey.split("\0")) : EMPTY_SET),
    [waitingCallsKey],
  );
  const canAskQuote = Boolean(agentInfo?.capabilities.side && online);
  const askAboutQuoteImpl = useCallback(
    (quote: string) => {
      quoteForSide(id, quote);
      openSide();
    },
    [id, openSide],
  );
  const askAboutQuote = canAskQuote ? askAboutQuoteImpl : undefined;
  const commandControls = useSessionCommands(id, openSide);
  const commandSendRef = useRef(commandControls.send);
  commandSendRef.current = commandControls.send;
  const hasDraft = useHasComposerDraft(id);
  const insets = usePageInsets();
  const systemInsets = useSafeAreaInsets();

  const composerActions = useMemo(
    () => ({
      quote: (quotedText: string, source?: string) => {
        const added = addComposerQuote(computer.key, id, quotedText, source);
        if (!added) return;
        requestComposerFocus(id);
        showToast({
          id: `quote:${id}`,
          message: pick({ zh: "已添加到引用", en: "Added quote to composer", ja: "引用に追加しました" }),
          durationMs: 2000,
        });
      },
      reuse: (reuseText: string) => {
        if (!reuseText.trim()) return;
        setComposerDraftText(computer.key, id, reuseText);
        requestComposerFocus(id);
        showToast({
          id: `reuse:${id}`,
          message: pick({ zh: "已填入输入框", en: "Filled into composer", ja: "入力欄にセットしました" }),
          durationMs: 1800,
        });
      },
    }),
    [computer.key, id, pick],
  );
  const currentTurnMode = liveTurnMode(view);
  const hasSwarmHint =
    currentTurnMode === "swarm" ||
    (subagents?.some((entry) => /swarm/i.test(`${entry.name ?? ""} ${entry.agentType ?? ""}`)) ?? false);
  const swarm = useSwarmProbe(id, {
    enabled: Boolean(online && ready && focused),
    hintActive: hasSwarmHint,
  });
  const hasSwarm = Boolean(swarm);
  const swarmLive = Boolean(swarm?.live);
  const openSwarm = useCallback(() => openSwarmBoard(id), [id]);
  const hasComputerPreviewRef = useRef(false);
  const previewModeRef = useRef<"shown" | "collapsed" | "hidden">("shown");
  const sideToolbar = Platform.OS === "ios" && !Platform.isPad && hasSideToolbar(systemInsets);
  // Duo's split keyboard can cover a pane without a matching phone keyboard translation.
  const ipadKeyboard = useIPadKeyboard(focused, sideToolbar);
  const keyboardHeight = useKeyboardState((state) => state.height);
  const reservedBottom = folded?.bottomReserved ?? consumedBottomInset;
  // On iPhone the glass can extend into the home indicator area. Only lift
  // the controls by the space their inner padding and keyboard gap don't cover.
  const controlClearance = Platform.OS === "ios" && !Platform.isPad ? COMPOSER_BOTTOM_GAP + COMPOSER_BOTTOM_PADDING : 0;
  const safeBottom = sideToolbar ? 0 : Math.max(insets.bottom, systemInsets.bottom);
  const bottomInset = ipadKeyboard.enabled && ipadKeyboard.overlap > 0
    ? 0
    : Math.max(0, safeBottom - reservedBottom - controlClearance);
  const keyboardOffset = ipadKeyboard.enabled ? keyboardHeight : reservedBottom + bottomInset;
  const [contentHeight, setContentHeight] = useState<number | null>(null);
  const { height: keyboardTranslation, progress: keyboardProgress } = useReanimatedKeyboardAnimation();
  const stickyEnabled = !ipadKeyboard.enabled;
  const composerKeyboardStyle = useAnimatedStyle(() => {
    const height = keyboardTranslation.get();
    const progress = height < 0 ? keyboardProgress.get() : 0;
    return { transform: [{ translateY: stickyEnabled ? height + progress * keyboardOffset : 0 }] };
  }, [keyboardTranslation, keyboardProgress, keyboardOffset, stickyEnabled]);
  const composerInset = useSharedValue(0);
  const headerHeight = useHeaderHeight();
  const connectionBanner = useConnectionBanner();
  const topInset = embedded || workspace?.headerConsumed ? 0 : headerHeight;
  // Keep the row outside the scroll view. It consumes the transparent bar's inset
  // and its own height, leaving the timeline, preview and composer the same bounds.
  const banner = showConnectionBanner && connectionBanner ? (
    <View style={{ width: "100%", maxWidth: 820, alignSelf: "center", paddingHorizontal: 16, paddingTop: topInset }}>
      {connectionBanner}
    </View>
  ) : null;
  const headerConsumed = embedded || workspace?.headerConsumed === true || !!banner;
  const introFrame = useAnimatedStyle(() => ({ bottom: composerInset.get(), paddingTop: headerConsumed ? 0 : headerHeight }));
  const listRef = useRef<TimelineRef>(null);
  const [atEnd, setAtEnd] = useState(true);

  const [quickVoicePending, setQuickVoicePending] = useState(initialQuickVoice);
  useEffect(() => {
    if (initialQuickVoice) setQuickVoicePending(true);
  }, [initialQuickVoice]);

  const [ttsEnabled, setTtsState] = useState(() => isCommuterTtsEnabled());

  useSessionSubscription(id, !embedded || active);
  useEffect(() => {
    if (ready && focused) void actions.loadSubagents(id).catch(() => {});
  }, [actions, id, ready, focused, subagentsTotal, hostSubagentsRunning]);

  const items = view?.items ?? NO_ITEMS;
  const derived = projection.derived(store.getState());
  const { timelineItems, answeredUserSig, openBox, changeCount, started: hasStarted } = derived;
  const readTimeline = useRef(() => timelineItems);
  readTimeline.current = () => projection.derived(store.getState()).timelineItems;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const answeredMap = useMemo(() => {
    void answeredUserSig;
    return new Map(
      itemsRef.current.flatMap((item) =>
        item.kind === "user" && !item.failed && !item.pending
          ? item.blocks.flatMap((block) => (block.type === "text" ? answeredQuestions(block.text) : []))
          : [],
      ),
    );
  }, [answeredUserSig]);
  const pendingQuestionsKey = useMemo(
    () => summary?.asyncQuestions?.map((question) => question.id).join("\0") ?? "",
    [summary?.asyncQuestions],
  );
  const pendingQuestionIds = useMemo(
    () => (pendingQuestionsKey ? new Set(pendingQuestionsKey.split("\0")) : undefined),
    [pendingQuestionsKey],
  );
  const answerAsync = useCallback(
    (question: AsyncQuestion, answer: string) => actions.answerAsync(id, question, answer),
    [actions, id],
  );
  const questions = useMemo(
    () => ({
      answered: answeredMap,
      pending: pendingQuestionIds,
      answer: answerAsync,
    }),
    [answeredMap, pendingQuestionIds, answerAsync],
  );
  const wrapUp = useMemo(() => ({
    open: openBox,
    reply: async (message: string) => {
      if ((await actions.send(id, [{ type: "text", text: message }])) === "failed") {
        throw new Error(pick({ zh: "消息发送失败，请重试", en: "Failed to send message, please retry", ja: "送信に失敗しました。再試行してください" }));
      }
    },
  }), [openBox, actions, id, pick]);

  const hasEarlier = (view?.startSeq ?? 0) > 0;
  const started = hasEarlier || hasStarted;
  const earlier = useMemo(
    () => (hasEarlier ? { loading: loadingEarlier, paused: !focused || !ready || !online, load: () => actions.loadEarlier(id) } : undefined),
    [hasEarlier, loadingEarlier, focused, ready, online, actions, id],
  );
  const [cachedAtOpen] = useState(() => items.length > 0);
  const wasReady = useRef(ready);
  if (ready) wasReady.current = true;

  const turnActive = summary ? summary.state === "running" || summary.state === "waiting" : false;
  const driver = view?.driver ?? summary?.driver;
  const look = agentLook(summary?.agent ?? "", agentInfo?.label);

  // Commuter Audio Summary: speak a concise summary when an active turn completes,
  // only while this screen is focused in the foreground, after buffered stream chunks flush.
  const prevTurnActive = useRef<boolean | null>(null);
  const ttsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ttsSpokeRef = useRef(false);
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const summaryRef = useRef(summary);
  summaryRef.current = summary;
  const viewTitleRef = useRef(view?.title);
  viewTitleRef.current = view?.title;
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const speechLocaleRef = useRef(speechLocale);
  speechLocaleRef.current = speechLocale;

  const stopCommuterSpeech = useCallback(() => {
    if (ttsTimerRef.current) {
      clearTimeout(ttsTimerRef.current);
      ttsTimerRef.current = null;
    }
    if (ttsSpokeRef.current) {
      ttsSpokeRef.current = false;
      void stopNativeSpeaking();
    }
  }, []);

  useEffect(() => {
    if (!focused || !ttsEnabled) stopCommuterSpeech();
  }, [focused, ttsEnabled, stopCommuterSpeech]);

  useEffect(() => () => stopCommuterSpeech(), [stopCommuterSpeech]);

  const summaryState = summary?.state;
  useEffect(() => {
    const wasActive = prevTurnActive.current;
    prevTurnActive.current = turnActive;
    if (turnActive) {
      stopCommuterSpeech();
      return;
    }
    if (
      wasActive === true &&
      !turnActive &&
      ttsEnabled &&
      focused &&
      AppState.currentState === "active" &&
      (summaryState === "idle" || summaryState === "error")
    ) {
      if (ttsTimerRef.current) clearTimeout(ttsTimerRef.current);
      // Wait past the 50ms stream coalesce batch window so final agent text chunks are committed.
      ttsTimerRef.current = setTimeout(() => {
        ttsTimerRef.current = null;
        if (!focusedRef.current || AppState.currentState !== "active") return;
        const latestSummary = summaryRef.current;
        if (!latestSummary) return;
        const currentTitle = sessionTitle(viewTitleRef.current ? { title: viewTitleRef.current } : latestSummary);
        const summarySpeech = summarizeTurnForSpeech(readTimeline.current(), localeRef.current, currentTitle);
        ttsSpokeRef.current = true;
        void speakNativeText(summarySpeech, speechLocaleRef.current);
      }, 80);
    }
  }, [turnActive, ttsEnabled, focused, summaryState, stopCommuterSpeech]);

  const toggleCommuterTts = useCallback(() => {
    const next = !ttsEnabled;
    setTtsState(next);
    setCommuterTtsEnabled(next);
    if (!next) void stopNativeSpeaking();
    haptics.selection();
  }, [ttsEnabled]);

  const forkActionRef = useRef<(() => void) | null>(null);
  const onFailedMessage = useCallback(
    (item: Extract<TimelineItem, { kind: "user" }>) => {
      const clientMessageId = item.id.replace(/^local-/, "");
      const canForkContinue = Boolean(item.failureReason && /分叉并继续|独占打开|Fork & Continue/i.test(item.failureReason));
      Alert.alert(
        pick({ zh: "消息没发出去", en: "Message not sent", ja: "メッセージを送信できませんでした" }),
        item.failureReason || pick({ zh: "要重新发送吗？", en: "Would you like to retry?", ja: "再送信しますか？" }),
        [
          { text: t("common.cancel"), style: "cancel" },
          // Only this unsent message goes, not the session.
          { text: pick({ zh: "删除这条消息", en: "Delete Message", ja: "このメッセージを削除" }), style: "destructive", onPress: () => actions.discard(clientMessageId) },
          ...(canForkContinue
            ? [{ text: pick({ zh: "分叉并继续", en: "Fork & Continue", ja: "フォークして続行" }), onPress: () => forkActionRef.current?.() }]
            : []),
          { text: t("common.retry"), onPress: () => void actions.retry(clientMessageId) },
        ],
      );
    },
    [actions, pick, t],
  );

  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement, contentInset } = event.nativeEvent;
    const distance = contentSize.height + (contentInset?.bottom ?? 0) - (contentOffset.y + layoutMeasurement.height);
    const fits = contentSize.height <= layoutMeasurement.height + 1;
    setAtEnd((current) => nextAtEnd(current, distance, fits));
  }, []);

  const scrollToEnd = () => {
    haptics.selection();
    void listRef.current?.scrollToEnd({ animated: true });
  };

  const [gitRefresh, setGitRefresh] = useState(0);
  const turnRunning = summary ? summary.state === "running" || summary.state === "waiting" : false;
  useEffect(() => {
    if (!turnRunning) setGitRefresh((value) => value + 1);
  }, [turnRunning]);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") setGitRefresh((value) => value + 1);
    });
    return () => subscription.remove();
  }, []);
  const git = useGitInfo(summary?.cwd, gitRefresh);
  const [mcpAppsCount, setMcpAppsCount] = useState(0);
  const mcpCapable = isMcpAppsCapable(agentInfo?.capabilities.mcpApps, summary?.agent);
  useEffect(() => {
    if (!online || !ready || !mcpCapable || !id) {
      setMcpAppsCount(0);
      return;
    }
    let cancelled = false;
    void link
      .call("mcp.apps", { sessionId: id }, 15_000)
      .then((res) => {
        if (!cancelled) setMcpAppsCount(Array.isArray(res?.apps) ? res.apps.length : 0);
      })
      .catch(() => {
        if (!cancelled) setMcpAppsCount(0);
      });
    return () => {
      cancelled = true;
    };
  }, [id, link, mcpCapable, online, ready, turnRunning]);
  const showMcpEntry = online && (mcpAppsCount > 0 || agentInfo?.capabilities.mcpApps === true);
  const hasMcpToolbar = mcpAppsCount > 0 && !toolbarActions.some((action) => action.key === "mcp");
  const [forking, setForking] = useState(false);
  const forkStateRef = useRef({ forking, git });
  forkStateRef.current = { forking, git };
  const fork = useCallback(
    (itemId: string | undefined, worktree: boolean) => {
      if (forkStateRef.current.forking) return;
      setForking(true);
      actions
        .forkSession(id, { itemId, worktree })
        .then((session) => {
          haptics.success();
          router.push({ pathname: "/session/[id]", params: { id: session.id } });
        })
        .catch((reason: unknown) => {
          haptics.error();
          Alert.alert(
            pick({ zh: "分叉失败", en: "Fork failed", ja: "フォークに失敗しました" }),
            describeActionError(reason),
          );
        })
        .finally(() => setForking(false));
    },
    [actions, id, pick],
  );
  forkActionRef.current = () => fork(undefined, false);
  const askFork = useCallback(
    (itemId?: string) => {
      Alert.alert(
        itemId
          ? pick({ zh: "从这里分叉", en: "Fork from here", ja: "ここからフォーク" })
          : pick({ zh: "分叉会话", en: "Fork Session", ja: "セッションをフォーク" }),
        itemId
          ? pick({
              zh: "新会话带着到这条回复为止的对话，这个会话不受影响。",
              en: "Starts a new session with history up to this turn; the current session stays untouched.",
              ja: "この返信までの履歴を引き継ぐ新しいセッションを作成します。",
            })
          : pick({
              zh: "新会话带着到现在为止的对话，这个会话不受影响。",
              en: "Starts a new session with the conversation so far; the current session stays untouched.",
              ja: "ここまでの履歴を引き継ぐ新しいセッションを作成します。",
            }),
        [
          { text: t("common.cancel"), style: "cancel" },
          {
            text: pick({ zh: "在当前目录继续", en: "Continue in current directory", ja: "現在のディレクトリで続行" }),
            onPress: () => fork(itemId, false),
          },
          ...(forkStateRef.current.git
            ? [
                {
                  text: pick({ zh: "在新的 worktree 里继续", en: "Continue in new Git worktree", ja: "新しい Worktree で続行" }),
                  onPress: () => fork(itemId, true),
                },
              ]
            : []),
        ],
      );
    },
    [fork, pick, t],
  );

  const guard = useCallback(async (work: () => Promise<unknown>, failure: string) => {
    try {
      await work();
    } catch (error) {
      haptics.error();
      Alert.alert(failure, describeActionError(error));
    }
  }, []);

  const openOutline = useCallback(() => setOutlineOpen(true), []);
  const closeOutline = useCallback(() => setOutlineOpen(false), []);
  const onSelectOutlineItem = useCallback((targetId: string) => {
    listRef.current?.scrollToItemId(targetId, true);
  }, []);
  const handlePreviewProbeState = useCallback((active: boolean, mode: "shown" | "collapsed" | "hidden") => {
    hasComputerPreviewRef.current = active;
    previewModeRef.current = mode;
  }, []);
  const openScreen = useCallback(() => {
    if (hasComputerPreviewRef.current && previewModeRef.current !== "shown") {
      setComputerPreviewMode(JSON.stringify([computer.key, id]), "shown");
    } else {
      router.push("/screen");
    }
  }, [computer.key, id]);
  const openChanges = useCallback(() => {
    haptics.selection();
    const { onOpenPanel: openPanel, workspace: ws } = sideContextRef.current;
    if (openPanel) openPanel("changes");
    else if (ws) ws.show("changes");
    else router.push({ pathname: "/session/[id]/changes", params: { id } });
  }, [id]);

  const tier = agentInfo?.tier;
  const canFork = tier !== "terminal" && online;
  const subagentsLabel = taskCount
    ? // The number counts what still runs, and says so: the sheet also lists finished and stopped tasks.
      tasksRunning
      ? pick({ zh: `后台任务（${tasksRunning} 个运行中）`, en: `Tasks (${tasksRunning} running)`, ja: `タスク（${tasksRunning} 件実行中）` })
      : pick({ zh: "后台任务", en: "Tasks", ja: "タスク" })
    : hasWorkflows
      ? pick({ zh: "Agent 与工作流", en: "Agents & Workflows", ja: "サブエージェントとワークフロー" })
      : subagentsRunning
        ? pick({ zh: `子智能体（${subagentsRunning}）`, en: `Subagents (${subagentsRunning})`, ja: `サブエージェント (${subagentsRunning})` })
        : pick({ zh: "子智能体", en: "Subagents", ja: "サブエージェント" });

  const hasGoalAction = commandControls.commands.some((command) => command.name === "goal") || Boolean(view?.goal);
  const canRelease = tier === "handoff" && driver === "remote";
  const summaryArchived = summary?.archived ?? false;
  const summaryCwd = summary?.cwd;
  const summaryNativeId = summary?.nativeId;
  const paneOpenTerminal = onOpenTerminal ?? paneHeader?.onOpenTerminal ?? workspace?.openTerminal;
  const paneOpenFiles = onOpenFiles ?? paneHeader?.onOpenFiles ?? workspace?.openFiles;

  const [transcriptMode, setTranscriptMode] = useState<TranscriptMode>("normal");
  const transcriptModes = transcriptAdapter(summary?.agent).modes;
  // A met goal leaves only a note that can be closed: the menu offers setting the next one.
  const goalShown = goalBar(view?.goal) === "goal";
  const openTerminal = useCallback(() => {
    if (paneOpenTerminal) {
      paneOpenTerminal();
      return;
    }
    if (!summaryCwd) return;
    void link
      .call("terminals.create", { cwd: summaryCwd })
      .then(({ terminal: created }) => {
        rememberTerminalOrigin(computer.key, created.id, id);
        router.push({ pathname: "/terminal/[id]", params: { id: created.id, computerKey: computer.key } });
      })
      .catch((error: unknown) => {
        Alert.alert(
          pick({ zh: "打开终端失败", en: "Failed to open terminal", ja: "ターミナルを開けませんでした" }),
          describeActionError(error),
        );
      });
  }, [paneOpenTerminal, summaryCwd, link, computer.key, id, pick]);
  // Three groups, in the order they are reached for: what to look at, what to do with the session,
  // and its housekeeping behind one row. The iPad header reads `section` and `toolbarKey` from these.
  const moreMenuItems = useMemo<HeaderMenuItem[]>(() => {
    if (!summaryCwd || summaryNativeId === undefined) return EMPTY_MENU_ITEMS;
    const copied = (value: string) => {
      void Clipboard.setStringAsync(value);
      haptics.success();
      showToast({ id: "session-copy", message: t("common.copied"), tone: "ok", durationMs: 1600 });
    };
    const viewTitle = transcriptCopy(locale).view;
    const manage: HeaderMenuItem[] = [
      {
        title: pick({ zh: "重命名", en: "Rename", ja: "名前を変更" }),
        icon: { sf: "pencil", md: "edit" },
        onPress: () => {
          if (summaryRef.current) renameSession(summaryRef.current);
        },
      },
      {
        title: summaryArchived ? pick({ zh: "取消归档", en: "Unarchive", ja: "アーカイブ解除" }) : pick({ zh: "归档", en: "Archive", ja: "アーカイブ" }),
        icon: summaryArchived ? { sf: "tray.and.arrow.up", md: "unarchive" } : { sf: "archivebox", md: "archive" },
        onPress: () => {
          const current = summaryRef.current;
          if (!current) return;
          void toggleArchived(current, actions).then((done) => {
            if (done && !current.archived) leaveSession();
          });
        },
      },
      {
        title: pick({ zh: "复制会话 ID", en: "Copy Session ID", ja: "セッション ID をコピー" }),
        icon: { sf: "number", md: "tag" },
        onPress: () => copied(summaryNativeId),
      },
      {
        title: pick({ zh: "复制项目路径", en: "Copy Project Path", ja: "プロジェクトパスをコピー" }),
        icon: { sf: "folder", md: "folder" },
        onPress: () => copied(summaryCwd),
      },
      {
        title: pick({ zh: "删除", en: "Delete", ja: "削除" }),
        icon: { sf: "trash", md: "delete" },
        destructive: true,
        onPress: () => {
          if (summaryRef.current) confirmDelete(summaryRef.current, actions, leaveSession);
        },
      },
    ];
    return [
      ...(started
        ? [{ section: "look", toolbarKey: "outline" as const, title: t("session.outline"), icon: OUTLINE_GLYPH, onPress: openOutline }]
        : []),
      { section: "look", toolbarKey: "changes", title: t("nav.changes"), icon: { sf: "plus.forwardslash.minus", md: "difference" }, onPress: openChanges },
      ...(hasSubagents
        ? [{
            section: "look",
            toolbarKey: "agents" as const,
            title: subagentsLabel,
            icon: AGENTS_GLYPH,
            onPress: () => router.push({ pathname: "/session/[id]/agents", params: { id } }),
          }]
        : []),
      ...(hasSwarm
        ? [{
            section: "look",
            title: swarmLive
              ? pick({ zh: "Swarm 看板（进行中）", en: "Swarm Board (Live)", ja: "Swarm ボード（実行中）" })
              : pick({ zh: "Swarm 看板", en: "Swarm Board", ja: "Swarm ボード" }),
            icon: { sf: "hexagon", md: "hub" } as const,
            onPress: openSwarm,
          }]
        : []),
      ...(showMcpEntry
        ? [{
            section: "look",
            toolbarKey: "mcp" as const,
            title: mcpAppsCount > 0
              ? pick({ zh: `MCP 应用（${mcpAppsCount}）`, en: `MCP Apps (${mcpAppsCount})`, ja: `MCP アプリ (${mcpAppsCount})` })
              : pick({ zh: "MCP 应用", en: "MCP Apps", ja: "MCP アプリ" }),
            icon: { sf: "puzzlepiece.extension", md: "extension" } as const,
            onPress: () => router.push({ pathname: "/session/[id]/mcp", params: { id } }),
          }]
        : []),
      { section: "look", toolbarKey: "screen", title: t("nav.screen"), icon: { sf: "desktopcomputer", md: "desktop_windows" }, onPress: openScreen },
      { section: "look", toolbarKey: "terminal", title: t("nav.terminals"), icon: { sf: "terminal", md: "terminal" }, onPress: openTerminal },
      {
        section: "look",
        toolbarKey: "preview",
        title: t("nav.ports"),
        icon: { sf: "globe", md: "language" },
        onPress: () => {
          const { onOpenPanel: openPanel, workspace: ws } = sideContextRef.current;
          if (openPanel) openPanel("preview");
          else if (ws) ws.show("preview");
          else router.push({ pathname: "/ports", params: { cwd: summaryCwd } });
        },
      },
      {
        section: "look",
        toolbarKey: "files",
        title: t("nav.files"),
        icon: { sf: "folder", md: "folder_open" },
        onPress: () => (paneOpenFiles ? paneOpenFiles() : router.push({ pathname: "/files", params: { path: summaryCwd } })),
      },
      ...(transcriptModes.length > 1
        ? [{
            section: "look",
            title: viewTitle,
            icon: { sf: "text.alignleft", md: "subject" } as const,
            children: transcriptModes.map((mode) => ({
              title: transcriptCopy(locale)[mode],
              flatTitle: `${viewTitle} · ${transcriptCopy(locale)[mode]}`,
              checked: mode === transcriptMode,
              icon: mode === transcriptMode ? ({ sf: "checkmark", md: "check" } as const) : ({ sf: "text.alignleft", md: "subject" } as const),
              onPress: () => setTranscriptMode(mode),
            })),
          }]
        : []),
      ...(canAskQuote
        ? [{
            section: "steer",
            title: sideCount
              ? pick({ zh: `旁支对话（${sideCount}）`, en: `Side Chat (${sideCount})`, ja: `サイド会話 (${sideCount})` })
              : pick({ zh: "旁支对话", en: "Side Chat", ja: "サイド会話" }),
            subtitle: pick({ zh: "问一句，不打断这一轮", en: "Ask without interrupting", ja: "現在のターンを止めずに質問" }),
            icon: { sf: "bubble.left.and.text.bubble.right", md: "forum" } as const,
            onPress: () => openSide(),
          }]
        : []),
      // With a goal set its card sits above the composer and opens the same page.
      ...(hasGoalAction && !goalShown
        ? [{
            section: "steer",
            title: pick({ zh: "持续目标", en: "Session Goal", ja: "継続ゴール" }),
            icon: { sf: "target", md: "flag" } as const,
            onPress: () => router.push({ pathname: "/session/[id]/goal", params: { id } }),
          }]
        : []),
      ...(canFork
        ? [{
            section: "steer",
            title: pick({ zh: "分叉会话", en: "Fork Session", ja: "セッションをフォーク" }),
            icon: { sf: "arrow.triangle.branch", md: "fork_right" } as const,
            onPress: () => askFork(),
          }]
        : []),
      ...(canRelease
        ? [{
            section: "steer",
            title: pick({ zh: "交还电脑", en: "Hand back to computer", ja: "PC へ操作を戻す" }),
            icon: { sf: "laptopcomputer", md: "laptop_mac" } as const,
            onPress: () =>
              void guard(
                () => actions.release(id),
                pick({ zh: "交还失败", en: "Release failed", ja: "切り替えに失敗しました" }),
              ),
          }]
        : []),
      {
        section: "steer",
        // The title is what a tap does, so the state needs no second line.
        title: ttsEnabled
          ? pick({ zh: "关闭语音播报", en: "Turn Off Read Aloud", ja: "読み上げをオフ" })
          : pick({ zh: "开启语音播报", en: "Turn On Read Aloud", ja: "読み上げをオン" }),
        checked: ttsEnabled,
        icon: ttsEnabled ? ({ sf: "speaker.slash", md: "volume_off" } as const) : ({ sf: "speaker.wave.2", md: "volume_up" } as const),
        onPress: toggleCommuterTts,
      },
      {
        section: "steer",
        title: pick({ zh: "会话设置", en: "Session Settings", ja: "セッション設定" }),
        icon: { sf: "slider.horizontal.3", md: "tune" },
        onPress: () => router.push({ pathname: "/session/[id]/settings", params: { id } }),
      },
      {
        section: "keep",
        title: pick({ zh: "管理会话", en: "Manage Session", ja: "セッションを管理" }),
        icon: { sf: "ellipsis.circle", md: "more_horiz" },
        // Android lists a submenu in place: each row already says what it does.
        children: manage.map((item) => ({ ...item, flatTitle: item.title })),
      },
    ];
  }, [
    transcriptModes,
    transcriptMode,
    locale,
    summaryCwd,
    summaryNativeId,
    summaryArchived,
    started,
    canAskQuote,
    sideCount,
    pick,
    openSide,
    hasGoalAction,
    goalShown,
    id,
    t,
    ttsEnabled,
    toggleCommuterTts,
    canFork,
    askFork,
    canRelease,
    guard,
    actions,
    openOutline,
    hasSubagents,
    subagentsLabel,
    hasSwarm,
    swarmLive,
    openSwarm,
    openChanges,
    openScreen,
    openTerminal,
    paneOpenFiles,
    showMcpEntry,
    mcpAppsCount,
    leaveSession,
  ]);

  // The bar holds one tool beside ⋯, so the title keeps its place: the changes once there are some
  // to review, the outline until then. Everything else is in the menu, which leaves out the one shown.
  const reviewKey = `${computer.key}:${id}`;
  if (changeCount > 0) reviewable.add(reviewKey);
  const hostKeys = toolbarActions.map((action) => action.key).join("\0");
  const barTool = useMemo<HeaderAction | undefined>(() => {
    const taken = new Set(hostKeys.split("\0"));
    if ((changeCount > 0 || reviewable.has(reviewKey)) && !suppressChangesAction && !taken.has("changes")) {
      return { kind: "button", key: "changes", icon: { sf: "plus.forwardslash.minus", md: "difference" }, label: t("nav.changes"), onPress: openChanges };
    }
    if (started && !taken.has("outline")) {
      return { kind: "button", key: "outline", icon: OUTLINE_GLYPH, label: t("session.outline"), onPress: () => { haptics.selection(); openOutline(); } };
    }
    return undefined;
  }, [changeCount, reviewKey, suppressChangesAction, hostKeys, started, t, openChanges, openOutline]);
  const barToolKey = barTool?.key;
  const headerActions = useMemo<HeaderAction[]>(
    () => [
      ...toolbarActions,
      ...(barTool ? [barTool] : []),
      {
        kind: "menu",
        key: "more",
        icon: { sf: "ellipsis", md: "more_vert" },
        label: pick({ zh: "更多", en: "More", ja: "その他" }),
        items: moreMenuItems.filter((item) => !item.toolbarKey || item.toolbarKey !== barToolKey),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `hostKeys` stands for the host's actions, which are a new array each render.
    [hostKeys, barTool, barToolKey, moreMenuItems, pick],
  );

  const queue = useMemo(() => shownQueue(summary?.queue, queueing), [summary?.queue, queueing]);

  const rawActivity = summary
    ? turnActivity({
        session: summary,
        progress: promptProgress,
        online,
        connecting,
        settling: settling && (cachedAtOpen || wasReady.current || items.length > 0),
        locked: linkStatus === "locked",
        ready,
        hasPermission: !!view?.permissions.length,
        queued: queue.length,
        view,
        locale,
      })
    : undefined;
  const actLabel = rawActivity?.label;
  const actTone = rawActivity?.tone;
  const actAnimated = rawActivity?.animated;
  const actStartedAt = rawActivity?.startedAt;
  const activity = useMemo(
    () =>
      actLabel !== undefined && actTone !== undefined && actAnimated !== undefined
        ? { label: actLabel, tone: actTone, animated: actAnimated, startedAt: actStartedAt }
        : undefined,
    [actLabel, actTone, actAnimated, actStartedAt],
  );

  const onAutoStartVoiceConsumed = useCallback(() => setQuickVoicePending(false), []);
  const handleSend = useCallback(
    (
      content: ContentBlock[],
      steer?: boolean,
      clientMessageId?: string,
      sendOptions?: { confirmBeforeShow?: boolean; onExternalLock?: (reason?: string) => void },
    ) => {
      // Sent while reading back: what was just said is the thing to look at.
      listRef.current?.followNow();
      return commandSendRef.current(content, steer, clientMessageId, sendOptions);
    },
    [],
  );
  const handleStop = useCallback(
    () => guard(() => actions.cancel(id), pick({ zh: "停止失败", en: "Stop failed", ja: "停止に失敗しました" })),
    [actions, guard, id, pick],
  );
  const handleUnqueue = useCallback(
    (clientMessageId: string) =>
      void guard(
        () => actions.unqueue(id, clientMessageId).then(() => {}),
        pick({ zh: "取消失败", en: "Unqueue failed", ja: "取り消しに失敗しました" }),
      ),
    [actions, guard, id, pick],
  );
  const handleTakeQueued = useCallback(
    (clientMessageId: string) => actions.takeQueued(id, clientMessageId),
    [actions, id],
  );
  const handleSendQueuedNow = useCallback(
    (clientMessageId: string) =>
      guard(
        () => actions.sendQueuedNow(id, clientMessageId),
        pick({ zh: "发送失败", en: "Send failed", ja: "送信失敗" }),
      ),
    [actions, guard, id, pick],
  );
  const handleReorderQueue = useCallback(
    (clientMessageIds: string[]) =>
      void guard(
        () => actions.reorderQueue(id, clientMessageIds),
        pick({ zh: "调整顺序失败", en: "Reorder failed", ja: "並び替えに失敗しました" }),
      ),
    [actions, guard, id, pick],
  );
  const handleCommands = useCallback(
    () => router.push({ pathname: "/session/[id]/commands", params: { id } }),
    [id],
  );
  const handleRespond = useCallback(
    (requestId: string, optionId: string) => actions.respond(id, requestId, optionId),
    [actions, id],
  );
  const handleAnswer = useCallback(
    (requestId: string, answers: QuestionAnswer[]) => actions.answer(id, requestId, answers),
    [actions, id],
  );
  const handleTakeover = useCallback(() => actions.takeover(id), [actions, id]);
  const handleForkQuick = useCallback(async () => {
    const session = await actions.forkSession(id, { worktree: false });
    transferComposerDraft(computer.key, id, session.id);
    router.push({ pathname: "/session/[id]", params: { id: session.id } });
  }, [actions, computer.key, id]);
  const handleSettings = useCallback(
    () => router.push({ pathname: "/session/[id]/settings", params: { id } }),
    [id],
  );

  const hasLiveWorkflow = useMemo(
    () => Object.values(workflows ?? {}).some((record) => workflowIsLive(record.workflow)),
    [workflows],
  );
  const viewGoal = view?.goal;
  const summaryAgent = summary?.agent;
  const summaryAsyncQuestions = summary?.asyncQuestions;
  const composerLeadingContent = useMemo(
    () =>
      summaryAgent ? (
        <>
          <SessionNotices sessionId={id} />
          <AgentInteractions agent={summaryAgent} />
          {summaryAsyncQuestions?.length ? (
            <AsyncQuestionCard sessionId={id} questions={summaryAsyncQuestions} agentName={look.name} disabled={!online} />
          ) : null}
          <ComposerGoal sessionId={id} goal={viewGoal} />
          {swarm?.live ? <SwarmLiveBar sessionId={id} swarm={swarm} insetHorizontal={0} /> : null}
          {tasksRunning > 0 || subagentsRunning > 0 || hasLiveWorkflow ? (
            <LiveWorkflowsBar sessionId={id} subagentsRunning={subagentsRunning} />
          ) : null}
        </>
      ) : null,
    [summaryAgent, id, summaryAsyncQuestions, look.name, online, viewGoal, swarm, tasksRunning, subagentsRunning, hasLiveWorkflow],
  );

  if (!summary) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.plain }}>
        {navigation ? <Stack.Screen options={{ title: "" }} /> : null}
        {banner ?? <View style={{ height: topInset }} />}
        <ScrollableState>
          {linkStatus === "locked" ? (
            <LockedComputer />
          ) : online && opening ? (
            // Not in the list's first page (archived, or older): the subscription's answer brings it.
            <LoadingState label={t("common.loading")} />
          ) : !online && !connecting ? (
            <WaitingForComputer what={pick({ zh: "这段对话", en: "this conversation", ja: "この会話" })} />
          ) : sessionsSynced && online ? (
            <EmptyState
              icon={{ sf: "questionmark.bubble", md: "help" }}
              title={pick({ zh: "找不到这个会话", en: "Session not found", ja: "セッションが見つかりません" })}
              message={pick({
                zh: "它可能已经在电脑上被删除了。",
                en: "It may have been removed on your computer.",
                ja: "PC 上で削除された可能性があります。",
              })}
              action={{ title: pick({ zh: "返回", en: "Back", ja: "戻る" }), onPress: leaveSession }}
            />
          ) : (
            <LoadingState label={t("connection.connecting")} />
          )}
        </ScrollableState>
      </View>
    );
  }

  const branch = branchOf(git) ?? summary.worktree?.branch;
  const subtitle = branch
    ? baseName(summary.worktree?.source ?? summary.cwd)
    : [baseName(summary.cwd), look.short, tier ? tierCopy[tier].label : null].filter(Boolean).join(" · ");

  const hasHistory = summary.lastSeq > 0 || !!summary.preview || !!summary.title;
  // History exists and none of it is here yet. Only a reachable computer can be waited on with a
  // skeleton; out of reach, say so instead of offering to "start" a conversation that has one.
  const awaiting = !ready && !wasReady.current && !cachedAtOpen && hasHistory;
  const loading = awaiting && (online || connecting);
  const starterPrompts = [
    { label: t("composer.quickSummarize"), prompt: t("composer.quickSummarizePrompt") },
    { label: t("composer.quickRunTests"), prompt: t("composer.quickRunTestsPrompt") },
    {
      label: pick({ zh: "梳理当前项目结构", en: "Map project architecture", ja: "プロジェクト構成を整理" }),
      prompt: pick({
        zh: "请简要梳理当前项目的目录结构、核心模块和构建测试方式。",
        en: "Summarize this project's directory structure, core modules, and build/test commands.",
        ja: "このプロジェクトのディレクトリ構成、主要モジュール、ビルド・テスト方法を整理してください。",
      }),
    },
  ];

  const intro =
    awaiting || started || hasDraft || view?.goal ? null : (
      <View style={{ alignItems: "center", gap: 12, paddingHorizontal: listLayout.inset }}>
        <AgentTile agent={summary.agent} size={56} />
        <View style={{ alignItems: "center", gap: 4 }}>
          <Text style={[type.headline, { color: colors.label }]}>{look.name}</Text>
          <Text style={[type.subhead, { color: colors.secondaryLabel, textAlign: "center" }]}>
            {tier
              ? tierCopy[tier].detail
              : pick({
                  zh: `在 ${baseName(summary.cwd)} 里开始对话`,
                  en: `Start a session in ${baseName(summary.cwd)}`,
                  ja: `${baseName(summary.cwd)} で会話を開始`,
                })}
          </Text>
        </View>
        {online && tier !== "terminal" ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 8, marginTop: 4 }}>
            {starterPrompts.map((starter) => (
              <Pressable
                key={starter.label}
                onPress={() => {
                  haptics.selection();
                  void commandControls.send([{ type: "text", text: starter.prompt }]);
                }}
                accessibilityRole="button"
                accessibilityLabel={starter.label}
                style={({ pressed }) => ({
                  paddingHorizontal: 13,
                  paddingVertical: 7,
                  borderRadius: 999,
                  backgroundColor: pressed ? colors.fillStrong : colors.fill,
                })}
              >
                <Text style={[type.footnote, { color: colors.label, fontWeight: "500" }]}>{starter.label}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </View>
    );

  return (
    <View ref={ipadKeyboard.ref} onLayout={ipadKeyboard.measure} style={{ flex: 1, paddingBottom: ipadKeyboard.overlap, backgroundColor: colors.plain }}>
      {paneHeader ? (
        <PadSessionHeader
          config={paneHeader}
          summary={summary}
          title={sessionTitle(view?.title ? { title: view.title } : summary)}
          cwdName={baseName(summary.cwd)}
          branch={branch}
          online={online}
          started={started}
          hasSubagents={hasSubagents}
          subagentsLive={subagentsRunning > 0 || tasksRunning > 0}
          subagentsLabel={subagentsLabel}
          hasMcpToolbar={hasMcpToolbar}
          mcpAppsCount={mcpAppsCount}
          moreMenuItems={moreMenuItems}
          onOpenOutline={openOutline}
          onOpenScreen={openScreen}
        />
      ) : null}
      {banner}
      <ContentHeight value={contentHeight}>
        <View onLayout={(event) => { const next = Math.round(event.nativeEvent.layout.height); if (next > 0) setContentHeight((prev) => (prev === next ? prev : next)); }} style={{ flex: 1, backgroundColor: colors.plain }}>
          <ComputerPreviewVisible value={false}>
            <ComputerPreviewProbe
              sessionId={id}
              onState={handlePreviewProbeState}
            />
          </ComputerPreviewVisible>
          {!navigation ? null : (
            <>
              <SessionNavigation
                navigationTitle={navigationTitle}
                agent={summary.agent}
                title={sessionTitle(view?.title ? { title: view.title } : summary)}
                subtitle={subtitle}
                branch={branch}
                ownBranch={!!summary.worktree}
                live={online && turnActive}
                actions={headerActions.length}
              />
              <HeaderActions actions={headerActions} />
            </>
          )}

          {loading ? null : (
            <LinkBase value={summary.cwd}>
              <TimelineSession.Provider value={id}>
                <TimelineComposerActions.Provider value={composerActions}>
                <TimelineFork.Provider value={canFork ? askFork : undefined}>
                  <TimelineQuestions.Provider value={questions}>
                    <TimelineSide.Provider value={askAboutQuote}>
                      <TimelineWaiting.Provider value={waitingCalls}>
                        <TimelineWrapUp.Provider value={wrapUp}>
                          <SessionTimeline
                            projection={projection}
                            computerPreview
                            previewHeaderConsumed={headerConsumed}
                            ref={listRef}
                            turnBreaks={view?.turnBreaks}
                            agent={summary.agent}
                            mode={transcriptMode}
                            turnDurations={view?.turnDurations}
                            planId={view?.planId}
                            turnActive={turnActive}
                            activity={awaiting ? undefined : activity}
                            composerInset={composerInset}
                            keyboardOffset={keyboardOffset}
                            onFailedMessage={onFailedMessage}
                            onScroll={onScroll}
                            earlier={earlier}
                            topFade={Platform.OS === "ios" && navigation && !headerConsumed ? headerHeight : undefined}
                          />
                        </TimelineWrapUp.Provider>
                      </TimelineWaiting.Provider>
                    </TimelineSide.Provider>
                  </TimelineQuestions.Provider>
                </TimelineFork.Provider>
                </TimelineComposerActions.Provider>
              </TimelineSession.Provider>
            </LinkBase>
          )}

          {intro ? (
            <Animated.View pointerEvents="box-none" style={[{ position: "absolute", left: 0, right: 0, top: 0, justifyContent: "center" }, introFrame]}>
              {intro}
            </Animated.View>
          ) : null}
          {loading ? <TimelineSkeleton label={t("common.loading")} top={headerConsumed ? 16 : headerHeight + 16} /> : null}
          {awaiting && !loading ? (
            <Animated.View pointerEvents="box-none" style={[{ position: "absolute", left: 0, right: 0, top: 0, justifyContent: "center" }, introFrame]}>
              {linkStatus === "locked" ? <LockedComputer /> : <WaitingForComputer what={pick({ zh: "这段对话", en: "this conversation", ja: "この会話" })} />}
            </Animated.View>
          ) : null}
          {forking ? (
            <View style={{ position: "absolute", inset: 0, alignItems: "center", justifyContent: "center" }} accessibilityViewIsModal>
              <Glass style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 18, paddingVertical: 13, borderRadius: radius.card }}>
                <ActivityIndicator color={colors.secondaryLabel} />
                <Text style={[type.subhead, { color: colors.label, fontWeight: "600" }]}>
                  {pick({ zh: "正在分叉…", en: "Forking session…", ja: "フォーク中…" })}
                </Text>
              </Glass>
            </View>
          ) : null}

          <Animated.View pointerEvents="box-none" style={[{ position: "absolute", left: 0, right: 0, bottom: 0 }, composerKeyboardStyle]}>
            <BottomBacking height={composerInset} />
            {!atEnd && items.length > 0 ? (
              // On the composer's trailing edge, clear of the column being read.
              <Animated.View
                entering={fadeEntering(reduced)}
                exiting={fadeExiting(reduced)}
                pointerEvents="box-none"
                style={{ width: "100%", maxWidth: 820, alignSelf: "center", alignItems: "flex-end", paddingRight: 6 }}
              >
                <Pressable
                  onPress={scrollToEnd}
                  accessibilityRole="button"
                  accessibilityLabel={pick({ zh: "回到底部", en: "Jump to bottom", ja: "最新へ移動" })}
                  style={({ pressed }) => ({ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.6 : 1 })}
                >
                  <View
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: 18,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: colors.cardRaised,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: colors.separator,
                      boxShadow: "0 2px 8px rgba(0,0,0,0.14)",
                    }}
                  >
                    <Icon sf="arrow.down" md="arrow_downward" size={15} color={colors.label} weight="semibold" />
                  </View>
                </Pressable>
              </Animated.View>
            ) : null}
            <View onLayout={(event) => composerInset.set(event.nativeEvent.layout.height)} style={{ width: "100%", maxWidth: 820, alignSelf: "center" }}>
              <Composer
                sessionId={id}
                cwd={summary.cwd}
                agent={summary.agent}
                agentInfo={agentInfo}
                online={online}
                connecting={connecting}
                turnActive={turnActive || summary.state === "unknown"}
                turnMode={liveTurnMode(view)}
                driver={driver}
                permission={view?.permissions[0]}
                permissions={view?.permissions}
                permissionCount={view?.permissions.length ?? 0}
                config={view?.config ?? EMPTY_CONFIG}
                sessionModel={summary.model}
                commands={commandControls.commands}
                usage={view?.usage}
                bottomInset={bottomInset}
                keyboardOffset={keyboardOffset}
                autoFocusOnPoseEntry={folded !== null}
                autoStartVoice={quickVoicePending}
                onAutoStartVoiceConsumed={onAutoStartVoiceConsumed}
                accessoryHeight={(items.length > 0 ? JUMP_TO_LATEST_HEIGHT : 0) + (embedded ? 0 : insets.top)}
                leadingContent={composerLeadingContent}
                onSend={handleSend}
                onStop={handleStop}
                queue={queue}
                onUnqueue={handleUnqueue}
                onTakeQueued={handleTakeQueued}
                onSendQueuedNow={handleSendQueuedNow}
                onReorderQueue={handleReorderQueue}
                onCommands={handleCommands}
                onRespond={handleRespond}
                onAnswer={handleAnswer}
                onTakeover={handleTakeover}
                onFork={handleForkQuick}
                onSettings={handleSettings}
              />
            </View>
          </Animated.View>

          <SessionOutlineSheet
            visible={outlineOpen}
            items={timelineItems}
            onClose={closeOutline}
            agent={summary?.agent}
            onSelectItem={onSelectOutlineItem}
          />
        </View>
      </ContentHeight>
    </View>
  );
});
