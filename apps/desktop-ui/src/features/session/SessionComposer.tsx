import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  formatConfigOptionDescription,
  computeSubmissionFingerprint,
  emptyView,
  hasHostFeature,
  isToggleConfigOption,
  resolveSubmissionId,
  liveTurnMode,
  shownQueue,
  subagentStatus,
  turnModeLabel,
  subagentDisplay,
  subagentRecordLive,
  timelineSubagents,
  type ClientState,
  type PendingSubmission,
  type QueueEntry,
  type SessionView,
  type TimelineItem,
} from "@linkshell/client-core";
import {
  RpcError,
  displayModelName,
  type AppErrorCode,
  type MethodResult,
  type ModelQuotaGroup,
  type SessionConfigOption,
  type SessionSummary,
} from "@linkshell/wire";
import { DESKTOP_LOCAL, formatShortcut, getPathForDroppedFile } from "@/bridge";
import {
  composerAttachments,
  composerDrafts,
  composerPastedDrafts,
  composerPendingSubmissions,
  diffReviewSessionKey,
  diffReviewStore,
  draftKeyFor,
  formatDiffReviewPrompt,
  formatOptionValueName,
  reportDesktopError,
  routerStore,
  sessionTitle,
  useActiveDesktopPlatform,
  useComposerDraft,
  useComposerSendKey,
  useDiffReviews,
  useI18n,
  type Connection,
  type Locale,
  type PastedTextBlock,
} from "@/core";
import { AgentMark, DesktopIcon } from "@/icons";
import {
  Button,
  IconButton,
  StatusDot,
  Tooltip,
  useDialogs,
} from "@/primitives";
import { ComposerBox } from "./ComposerBox";
import {
  CachedModelsRefreshChip,
  ComposerEffortPicker,
  ComposerModePicker,
  ComposerModelPicker,
  isEffortConfigOption,
  resolveFastToggleMeta,
  type CombinedEffortConfig,
  type EffortInlineModelSwitch,
} from "./ComposerConfigPickers";
import {
  composerQuotes,
  composeTextWithQuotes,
  useComposerQuotes,
  type ComposerQuoteItem,
} from "./composer-quotes";
import {
  openInspectorTab,
  openSubagentInInspector,
  toggleSwarmInspectorTab,
} from "../inspector";
import { quoteMarkdown } from "../inspector/side-chat-store";
import {
  buildPromptContentBlocks,
  buildSessionCommands,
  computeDraftTextFingerprint,
  configCategoryIcon,
  configOptionDisplayLabel,
  configValueDisplayName,
  describeActionError,
  extractUserPromptHistory,
  formatConfigOptionLabel,
  formatConfigValueHint,
  formatQueuedEntrySummary,
  isSubmissionConfirmedByHost,
  lastConfirmedItemId,
  prepareComposerAttachment,
  reportOnFailure,
  resolveSlashExecution,
  restoreComposerDraftFromBlocks,
  revokeAttachmentPreviews,
  sessionKeyOf,
  sessionUiStore,
  sideCommandName,
  useClientSelector,
  useSessionCopy,
  useTransientActionError,
  type ComposerAttachment,
  type DroppedFileItem,
} from "./session-helpers";
import "./SessionComposer.css";

const EMPTY_SUBAGENTS: NonNullable<ClientState["subagents"][string]> = [];
const EMPTY_COMMANDS: SessionView["commands"] = [];
const EMPTY_CONFIG: SessionView["config"] = [];

// The selector runs on every store update of every session; a view's `items` array keeps its
// identity until that session's timeline changes, so the walk is only redone when it did.
const subagentPillKeyCache = new WeakMap<readonly TimelineItem[], string>();

/** Primitive signature for the floating subagent pill so 60 Hz text chunks never re-render SessionComposer. */
export function computeSubagentPillKey(items: readonly TimelineItem[] | undefined): string {
  if (!items || items.length === 0) return "";
  const cached = subagentPillKeyCache.get(items);
  if (cached !== undefined) return cached;
  const key = walkSubagentPillKey(items);
  subagentPillKeyCache.set(items, key);
  return key;
}

function walkSubagentPillKey(items: readonly TimelineItem[]): string {
  // Nested agents count too, each once, by the rule the phone uses.
  const spawned = timelineSubagents({ items });
  if (spawned.length === 0) return "";
  const running = spawned.filter((item) => subagentStatus(item).live).length;
  const latest = spawned.at(-1)!;
  const detail = latest.detail?.type === "subagent" ? latest.detail : undefined;
  return `${spawned.length}\0${running}\0${latest.id}\0${detail?.name || ""}\0${detail?.agentType || ""}`;
}

interface SessionComposerProps {
  connection: Connection;
  session: SessionSummary;
  view?: SessionView;
  onSystemFeedback?: (message: string) => void;
  onRegisterFileDrop?: (handler: ((files: Array<File | DroppedFileItem>) => void) | null) => void;
}

export const SessionComposer = memo(function SessionComposer({
  connection,
  session,
  view: passedView,
  onSystemFeedback,
  onRegisterFileDrop,
}: SessionComposerProps) {
  const { locale, t } = useI18n();
  const activePlatform = useActiveDesktopPlatform();
  const sendKeyMode = useComposerSendKey();
  const dialogs = useDialogs();
  const copy = useSessionCopy();
  const computerKey = connection.computer.key;
  const sessionKey = sessionKeyOf(computerKey, session.id);
  const reviewKey = diffReviewSessionKey(computerKey, session.id) ?? sessionKey;

  const online = useClientSelector(connection, (s) => s.status === "online", false);
  const sessionReady = useClientSelector(
    connection,
    (s) => Boolean(s.ready[session.id]),
    false,
  );
  const linkReady = online && sessionReady;
  const machine = useClientSelector(connection, (s) => s.machine, undefined);
  const agentInfo = useClientSelector(
    connection,
    (s) => s.machine?.agents.find((entry) => entry.id === session.agent),
    undefined,
  );
  const agentCapabilities = agentInfo?.capabilities;

  // Narrow selectors isolate SessionComposer from 60 Hz `views[sessionId]` text/tool churn.
  const storeTurnActive = useClientSelector(
    connection,
    (s) => Boolean(s.views[session.id]?.turnActive),
    false,
  );
  const storeDriver = useClientSelector(
    connection,
    (s) => s.views[session.id]?.driver,
    undefined,
  );
  const storeCommands = useClientSelector(
    connection,
    (s) => s.views[session.id]?.commands ?? EMPTY_COMMANDS,
    EMPTY_COMMANDS,
  );
  const storeConfig = useClientSelector(
    connection,
    (s) => s.views[session.id]?.config ?? EMPTY_CONFIG,
    EMPTY_CONFIG,
  );
  const storeUsage = useClientSelector(
    connection,
    (s) => s.views[session.id]?.usage,
    undefined,
  );
  const storeSubagentPillKey = useClientSelector(
    connection,
    (s) => computeSubagentPillKey(s.views[session.id]?.items),
    "",
  );

  const viewTurnActive = passedView ? passedView.turnActive : storeTurnActive;
  const viewDriver = passedView ? passedView.driver : storeDriver;
  const viewCommands = passedView ? passedView.commands : storeCommands;
  const viewConfig = passedView ? passedView.config : storeConfig;
  const viewUsage = passedView ? passedView.usage : storeUsage;
  const subagentPillKey = passedView
    ? computeSubagentPillKey(passedView.items)
    : storeSubagentPillKey;

  const queueing = useClientSelector(
    connection,
    (s) => s.queueing[session.id],
    undefined,
  );
  const storeSubagents = useClientSelector(
    connection,
    (s) => s.subagents[session.id] ?? EMPTY_SUBAGENTS,
    EMPTY_SUBAGENTS,
  );
  // Live running subagents pill (shown only while subagents are actively running)
  const subagentSummary = useMemo(() => {
    let spawnedCount = 0;
    let spawnedRunning = 0;
    let latestItemId: string | undefined;
    let latestName: string | undefined;
    let latestAgent: string | undefined;
    if (subagentPillKey) {
      const [cnt, run, id, name, agent] = subagentPillKey.split("\0");
      spawnedCount = Number(cnt) || 0;
      spawnedRunning = Number(run) || 0;
      latestItemId = id || undefined;
      latestName = name || undefined;
      latestAgent = agent || undefined;
    }
    if (storeSubagents.length > 0) {
      // A record's reported state wins over its `running` flag, as in client-core's counts.
      const activeStore = storeSubagents.filter(subagentRecordLive).length;
      const runningEntry = storeSubagents.find(subagentRecordLive);
      const latest = runningEntry ?? (latestItemId ? undefined : storeSubagents[0]);
      return {
        count: Math.max(spawnedCount, storeSubagents.length),
        running: Math.max(spawnedRunning, activeStore),
        latestItemId: latest?.toolCallId ?? latestItemId,
        latestName: latest ? latest.name : latestName,
        latestAgent: latest ? latest.agentType : latestAgent,
      };
    }
    return {
      count: spawnedCount,
      running: spawnedRunning,
      latestItemId,
      latestName,
      latestAgent,
    };
  }, [storeSubagents, subagentPillKey]);
  // With the session's list fetched, the pill counts what the inspector lists (as the phone
  // does); before that, the host's live count: the timeline only knows a background agent
  // started, not that it still works.
  const hostSubagents = session.subagents;
  const pill = hostSubagents && storeSubagents === EMPTY_SUBAGENTS
    ? { ...subagentSummary, count: hostSubagents.total, running: hostSubagents.running }
    : subagentSummary;

  // The running turn's mode (Boost, Swarm, Teamwork…), shown while that turn runs.
  const storeTurnMode = useClientSelector(
    connection,
    (s) => (passedView ? undefined : liveTurnMode(s.views[session.id])),
    undefined,
  );
  const turnMode = passedView ? liveTurnMode(passedView) : storeTurnMode;

  const hasStatusPills = pill.running > 0 || Boolean(turnMode);

  const [uploadingEntries, setUploadingEntries] = useState<
    Array<QueueEntry & { willQueue: boolean }>
  >([]);

  const baseQueueItems = useMemo(
    () => shownQueue(session.queue, queueing),
    [queueing, session.queue],
  );
  const queueItems = useMemo(() => {
    const preQueued = uploadingEntries.filter((entry) => entry.willQueue);
    if (preQueued.length === 0) return baseQueueItems;
    const known = new Set(baseQueueItems.map((entry) => entry.clientMessageId));
    return [
      ...baseQueueItems,
      ...preQueued.filter((entry) => !known.has(entry.clientMessageId)),
    ];
  }, [baseQueueItems, uploadingEntries]);
  const directUploads = useMemo(
    () => uploadingEntries.filter((entry) => !entry.willQueue),
    [uploadingEntries],
  );

  const reviews = useDiffReviews(reviewKey);

  const draftKey = draftKeyFor(computerKey, session.id);
  const {
    text,
    setText,
    clearSubmitted,
    pastedBlocks,
    setPastedBlocks,
    attachments,
    setAttachments,
    pendingSubmission,
    setPendingSubmission,
    clearPendingSubmission,
  } = useComposerDraft(draftKey);
  const { quotes, removeQuote, setQuotes, clearQuotes } = useComposerQuotes(draftKey);

  const [sendingReview, setSendingReview] = useState(false);
  const [watchingErrorSeq, setWatchingErrorSeq] = useState(false);
  const [hasReviewPending, setHasReviewPending] = useState(false);
  const watchFullView = Boolean(pendingSubmission || hasReviewPending);
  const watchedLastSeq = useClientSelector(
    connection,
    (s) => (watchingErrorSeq || watchFullView ? (s.views[session.id]?.lastSeq ?? 0) : 0),
    0,
  );

  const {
    error: sendError,
    setError: setSendError,
    clearError: clearSendError,
    clearForSubmission: clearSendErrorForSubmission,
  } = useTransientActionError({
    ready: linkReady,
    readReadyNow: () => {
      const state = connection.store.getState();
      return state.status === "online" && Boolean(state.ready[session.id]);
    },
    lastSeq: passedView ? passedView.lastSeq : watchedLastSeq,
    resetKey: sessionKey,
  });

  useEffect(() => {
    setWatchingErrorSeq(Boolean(sendError));
  }, [sendError]);

  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const quotesRef = useRef(quotes);
  quotesRef.current = quotes;
  const pastedBlocksRef = useRef(pastedBlocks);
  pastedBlocksRef.current = pastedBlocks;
  const inFlightAttachmentsRef = useRef(new Set<ComposerAttachment>());
  const sendChainRef = useRef<Promise<unknown>>(Promise.resolve());
  // A send can resolve after this composer is gone (the person switched sessions).
  const aliveRef = useRef(true);
  // The same attachment is uploaded once even when the send is retried.
  const uploadCacheRef = useRef(new Map<string, string>());
  const submittedDraftRef = useRef<
    | {
        clientMessageId: string;
        fingerprint: string;
        rawDraftText: string;
        quotes: readonly ComposerQuoteItem[];
        pastedBlocks: readonly PastedTextBlock[];
        attachments: readonly ComposerAttachment[];
        baselineLastSeq: number;
        baselineTailItemId?: string;
      }
    | undefined
  >(undefined);
  const reviewPendingSubmissionRef = useRef<
    | {
        submission: PendingSubmission;
        baselineLastSeq: number;
        baselineTailItemId?: string;
      }
    | undefined
  >(undefined);

  useEffect(() => {
    aliveRef.current = true;
    const inFlight = inFlightAttachmentsRef.current;
    return () => {
      aliveRef.current = false;
      // Keep draft attachments in `composerAttachments` alive across route switches;
      // only clean up detached previews that were already in flight when unmounting.
      if (inFlight.size > 0) {
        revokeAttachmentPreviews([...inFlight]);
        inFlight.clear();
      }
    };
  }, []);

  const clearSubmittedDraftSnapshot = useCallback(
    (
      snapshot: NonNullable<typeof submittedDraftRef.current>,
      options?: { requireUneditedTextForAttachments?: boolean },
    ) => {
      if (submittedDraftRef.current?.clientMessageId === snapshot.clientMessageId) {
        submittedDraftRef.current = undefined;
      }
      clearPendingSubmission();
      const unedited = composerDrafts.getState().read(draftKey) === snapshot.rawDraftText;
      clearSubmitted(snapshot.rawDraftText);
      if (options?.requireUneditedTextForAttachments && !unedited) {
        return;
      }
      if (snapshot.quotes.length > 0) {
        setQuotes((prev) => prev.filter((item) => !snapshot.quotes.includes(item)));
      }
      if (snapshot.pastedBlocks.length > 0) {
        setPastedBlocks((prev) => prev.filter((item) => !snapshot.pastedBlocks.includes(item)));
      }
      if (snapshot.attachments.length > 0) {
        revokeAttachmentPreviews(snapshot.attachments);
        if (aliveRef.current) {
          setAttachments((prev) => prev.filter((item) => !snapshot.attachments.includes(item)));
        }
      }
    },
    [clearPendingSubmission, clearSubmitted, draftKey, setAttachments, setPastedBlocks, setQuotes],
  );

  // A legacy host can echo the same submission under a different id. Remove only the
  // leftover failed copy after confirmation, never the confirmed row or an unrelated failure.
  const removeConfirmedFailure = useCallback((id: string) => {
    const state = connection.store.getState();
    const view = state.views[session.id];
    const at = view?.index[`local-${id}`];
    const item = at === undefined ? undefined : view?.items[at];
    if (item?.kind === "user" && item.failed && state.outbox[id]) state.discard(id);
  }, [connection.store, session.id]);

  // Reconcile a submission that actually reached the host before a network blip or timeout:
  // once the host confirms it via timeline echo or queue summary, clear the unedited draft and error.
  // Selected as a boolean so a pending send does not re-render the composer on every streamed batch.
  const pendingConfirmed = useClientSelector(
    connection,
    (s) => {
      if (!pendingSubmission) return false;
      const snapshot =
        submittedDraftRef.current?.clientMessageId === pendingSubmission.clientMessageId
          ? submittedDraftRef.current
          : undefined;
      return isSubmissionConfirmedByHost(
        passedView ?? s.views[session.id],
        session.queue,
        pendingSubmission.clientMessageId,
        snapshot
          ? {
              fingerprint: snapshot.fingerprint,
              baselineLastSeq: snapshot.baselineLastSeq,
              baselineTailItemId: snapshot.baselineTailItemId,
            }
          : undefined,
      );
    },
    false,
  );

  useEffect(() => {
    if (!pendingSubmission || !pendingConfirmed) return;
    removeConfirmedFailure(pendingSubmission.clientMessageId);
    const snapshot =
      submittedDraftRef.current?.clientMessageId === pendingSubmission.clientMessageId
        ? submittedDraftRef.current
        : undefined;
    if (snapshot) {
      clearSubmittedDraftSnapshot(snapshot, { requireUneditedTextForAttachments: true });
    } else {
      clearPendingSubmission();
      const draftWithQuotes = quotes.length > 0 ? composeTextWithQuotes(quotes, text) : text;
      if (
        attachmentsRef.current.length === 0 &&
        computeDraftTextFingerprint(draftWithQuotes, pastedBlocks) === pendingSubmission.fingerprint
      ) {
        clearSubmitted(text);
        if (quotes.length > 0) {
          clearQuotes();
        }
        if (pastedBlocks.length > 0) {
          setPastedBlocks([]);
        }
      }
    }
    clearSendErrorForSubmission(pendingSubmission.clientMessageId);
  }, [
    clearPendingSubmission,
    clearQuotes,
    clearSendErrorForSubmission,
    clearSubmitted,
    clearSubmittedDraftSnapshot,
    pastedBlocks,
    pendingConfirmed,
    pendingSubmission,
    quotes,
    removeConfirmedFailure,
    setPastedBlocks,
    text,
  ]);

  const reviewConfirmed = useClientSelector(
    connection,
    (s) => {
      const pendingReview = hasReviewPending ? reviewPendingSubmissionRef.current : undefined;
      if (!pendingReview) return false;
      return isSubmissionConfirmedByHost(
        passedView ?? s.views[session.id],
        session.queue,
        pendingReview.submission.clientMessageId,
        {
          fingerprint: pendingReview.submission.fingerprint,
          baselineLastSeq: pendingReview.baselineLastSeq,
          baselineTailItemId: pendingReview.baselineTailItemId,
        },
      );
    },
    false,
  );

  useEffect(() => {
    const pendingReview = reviewPendingSubmissionRef.current;
    if (!reviewConfirmed || !pendingReview) return;
    removeConfirmedFailure(pendingReview.submission.clientMessageId);
    reviewPendingSubmissionRef.current = undefined;
    setHasReviewPending(false);
    const prompt = formatDiffReviewPrompt(reviews);
    if (
      prompt &&
      computeSubmissionFingerprint([{ type: "text", text: prompt }]) ===
        pendingReview.submission.fingerprint
    ) {
      diffReviewStore.getState().clearSession(reviewKey);
    }
    clearSendErrorForSubmission(pendingReview.submission.clientMessageId);
  }, [clearSendErrorForSubmission, removeConfirmedFailure, reviewConfirmed, reviewKey, reviews]);

  const isRunning = session.state === "running" || viewTurnActive;
  const driver = viewDriver ?? session.driver;
  const desktopDriven = driver === "desktop";
  const handoffDriven = (agentInfo?.tier === "handoff" && desktopDriven) || (!agentInfo?.tier && session.agent === "claude" && desktopDriven);
  // An observed multi-client session (e.g. Codex) is exclusively writer-locked by an external desktop app.
  // Older hosts (without `externalLockObservation`) may leave `driver === "desktop"` stale while idle until
  // the user sends a message to trigger `takeUp()`, so keep idle unlocked on older hosts for backward compatibility.
  const multiClientDesktop = (agentInfo?.tier === "multi_client" || (!agentInfo?.tier && session.agent === "codex")) && desktopDriven;
  const externalLocked = multiClientDesktop && (isRunning || hasHostFeature(machine, "externalLockObservation"));
  // Keep externally locked Codex sessions editable by default; only degrade into the manual
  // Recheck / Fork banner once an actual send attempt is rejected by the external writer lock.
  const [externalLockFallback, setExternalLockFallback] = useState<{
    sessionId: string;
    reason?: string;
  } | null>(null);
  const showExternalLockBanner =
    multiClientDesktop && externalLockFallback?.sessionId === session.id;
  const [confirmingSend, setConfirmingSend] = useState(false);
  const [modelQuotas, setModelQuotas] = useState<ModelQuotaGroup[] | undefined>(undefined);
  const [modelSnapshot, setModelSnapshot] = useState<{
    cached?: boolean;
    cachedAt?: number;
    canLaunch?: boolean;
    models?: MethodResult<"agents.models">["models"];
  }>({});
  const [modelsRefreshing, setModelsRefreshing] = useState(false);
  const modelScopeRef = useRef("");
  const currentModelScope = `${connection.computer.key}\n${session.agent}\n${session.cwd}`;
  modelScopeRef.current = currentModelScope;
  const refreshModelsAndQuotas = useCallback(
    (forceRefresh = false) => {
      if (!online) return;
      const state = connection.store.getState();
      if (typeof state.agentModels !== "function") return;
      const scopeAtStart = currentModelScope;
      if (forceRefresh) setModelsRefreshing(true);
      const req = forceRefresh
        ? state.agentModels(session.agent, session.cwd, undefined, true)
        : state.agentModels(session.agent, session.cwd);
      void req
        .then((res) => {
          if (modelScopeRef.current !== scopeAtStart) return;
          if (Array.isArray(res?.quotas)) {
            setModelQuotas(res.quotas.length > 0 ? res.quotas : undefined);
          } else {
            setModelQuotas(undefined);
          }
          setModelSnapshot({
            cached: Boolean(res?.cached),
            cachedAt: res?.cachedAt,
            canLaunch: Boolean(res?.canLaunch),
            models: Array.isArray(res?.models) && res.models.length > 0 ? res.models : undefined,
          });
        })
        .catch(() => {})
        .finally(() => {
          if (forceRefresh && modelScopeRef.current === scopeAtStart) {
            setModelsRefreshing(false);
          }
        });
    },
    [online, connection, session.agent, session.cwd, currentModelScope],
  );
  useEffect(() => {
    setModelQuotas(undefined);
    setModelSnapshot({});
    setModelsRefreshing(false);
    if (online && session.agent === "antigravity") {
      refreshModelsAndQuotas(false);
    }
  }, [connection, session.agent, session.cwd, online, refreshModelsAndQuotas]);
  const [forking, setForking] = useState(false);
  const [rechecking, setRechecking] = useState(false);

  useEffect(() => {
    if (!multiClientDesktop && externalLockFallback) {
      setExternalLockFallback(null);
    }
  }, [multiClientDesktop, externalLockFallback]);

  // Register full-canvas drag-and-drop file attachment bridge from SessionWorkspace.
  const ingestExternalFiles = useCallback(
    async (files: Array<File | DroppedFileItem>) => {
      if (handoffDriven || showExternalLockBanner) return;
      const isLocalHost = computerKey === DESKTOP_LOCAL;
      const added: ComposerAttachment[] = [];
      for (const entry of files) {
        const rawFile = entry instanceof File ? entry : entry.file;
        const isDir = entry instanceof File ? false : entry.isDir;
        try {
          const localHostPath = isLocalHost
            ? getPathForDroppedFile(rawFile) || undefined
            : undefined;
          const prepared = await prepareComposerAttachment(rawFile, locale, {
            localHostPath,
            isDir,
          });
          added.push(prepared);
        } catch (error) {
          reportDesktopError(error);
        }
      }
      if (added.length > 0 && aliveRef.current) {
        setAttachments((prev) => [...prev, ...added]);
        clearSendError();
      }
    },
    [clearSendError, computerKey, handoffDriven, locale, setAttachments, showExternalLockBanner],
  );

  useEffect(() => {
    if (!onRegisterFileDrop) return undefined;
    onRegisterFileDrop((files) => {
      void ingestExternalFiles(files);
    });
    return () => onRegisterFileDrop(null);
  }, [ingestExternalFiles, onRegisterFileDrop]);

  const getPromptHistory = useCallback(() => {
    const items = passedView?.items ?? connection.store.getState().views[session.id]?.items;
    return extractUserPromptHistory(items);
  }, [connection.store, passedView, session.id]);

  // While the computer's own terminal drives a handoff session, or an external desktop app
  // exclusively holds a multi-client session (Codex), messages cannot steer mid-turn across processes.
  const canSteer = Boolean(
    agentCapabilities?.steer &&
      !(agentInfo?.tier === "handoff" && desktopDriven) &&
      !externalLocked,
  );
  const sendShortcut = sendKeyMode === "mod-enter" ? "Mod+Enter" : "Enter";
  const steerShortcut =
    sendKeyMode === "mod-enter"
      ? activePlatform === "macos"
        ? "Shift+Mod+Enter"
        : "Mod+Shift+Enter"
      : "Mod+Enter";
  const busyPlaceholder =
    sendKeyMode === "mod-enter"
      ? copy.composerBusyModEnterPlaceholder(
          formatShortcut({ key: "enter" }, activePlatform),
        )
      : canSteer
        ? copy.composerBusyPlaceholder
        : copy.composerInterruptPlaceholder;
  const sideCommand = agentCapabilities?.side ? sideCommandName(session.agent) : undefined;

  const commands = useMemo(
    () =>
      buildSessionCommands(session.agent, viewCommands, copy, {
        sideCommand,
        config: viewConfig,
        capabilities: agentCapabilities,
        locale,
      }),
    [agentCapabilities, copy, locale, session.agent, sideCommand, viewCommands, viewConfig],
  );

  // Order config options cleanly like Codex: model -> effort -> model_config -> mode (+ folded toggles) -> other
  const orderedConfigs = useMemo(() => {
    const rank: Record<string, number> = {
      model: 0,
      effort: 1,
      model_config: 2,
      mode: 3,
      other: 4,
    };
    const next = [...(viewConfig ?? [])].filter((opt) => opt.values.length > 0);
    const existingModelIdx = next.findIndex((opt) => opt.category === "model");
    const matchSnapshotModel = (raw: string | undefined) => {
      const trimmed = raw?.trim();
      if (!trimmed || !modelSnapshot.models?.length) return undefined;
      return modelSnapshot.models.find(
        (m) => m.value === trimmed || m.name === trimmed,
      )?.value;
    };
    if (existingModelIdx < 0) {
      if (modelSnapshot.models && modelSnapshot.models.length > 0) {
        const current =
          matchSnapshotModel(session.model) ??
          session.model?.trim() ??
          modelSnapshot.models[0]!.value;
        next.push({
          id: "model",
          name: "Model",
          category: "model",
          current,
          values: modelSnapshot.models,
        });
      } else if (session.model?.trim()) {
        const model = session.model.trim();
        next.push({
          id: "model",
          name: "Model",
          category: "model",
          current: model,
          values: [{ value: model, name: displayModelName(model) }],
        });
      }
    } else if (
      next[existingModelIdx]!.values.length <= 1 &&
      modelSnapshot.models &&
      modelSnapshot.models.length > 1
    ) {
      const current =
        matchSnapshotModel(next[existingModelIdx]!.current) ??
        next[existingModelIdx]!.current;
      next[existingModelIdx] = {
        ...next[existingModelIdx]!,
        current,
        values: modelSnapshot.models,
      };
    }
    return next.sort((a, b) => (rank[a.category] ?? 9) - (rank[b.category] ?? 9));
  }, [modelSnapshot.models, session.model, viewConfig]);

  const modeOption = useMemo(
    () => orderedConfigs.find((opt) => opt.category === "mode" && !isToggleConfigOption(opt)),
    [orderedConfigs],
  );

  const modelOption = useMemo(
    () => orderedConfigs.find((opt) => opt.category === "model"),
    [orderedConfigs],
  );
  const activeModelLabel = modelOption
    ? configOptionDisplayLabel(modelOption, locale)
    : session.model?.trim()
      ? displayModelName(session.model.trim())
      : undefined;

  const fastToggleOption = useMemo(
    () => orderedConfigs.find((opt) => resolveFastToggleMeta(opt) !== null),
    [orderedConfigs],
  );

  const inlineModelSwitch: EffortInlineModelSwitch | undefined = useMemo(() => {
    if (!modelOption || modelOption.values.length < 2) return undefined;
    return {
      heading: formatConfigOptionLabel(modelOption, locale),
      currentValue: modelOption.current,
      currentLabel: configOptionDisplayLabel(modelOption, locale),
      defaultBadgeLabel: formatOptionValueName("default", locale),
      refreshLabel: copy.refreshModels,
      optionClassName: "composer-chip-option",
      entries: modelOption.values.map((entry) => ({
        value: entry.value,
        label: configValueDisplayName(modelOption, entry, locale),
        description: formatConfigValueHint(modelOption, entry.value, locale),
        badge: entry.badge,
        group: entry.group,
        isDefault: entry.value === "default",
      })),
      onRefresh: online ? () => refreshModelsAndQuotas(true) : undefined,
      onSelect: (value) => void handleSetConfig(modelOption, value),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelOption, locale, copy.refreshModels, online, refreshModelsAndQuotas]);

  // Fold binary on/off toggles (e.g. Plan mode, Fast mode) into the Mode/Permissions menu like Codex
  // instead of showing mysterious unlabeled "⚙ 关" chips on the composer bar.
  // When both Model and Effort exist, fold Effort into the unified Codex-style Model+Effort picker
  // so both model & reasoning strength live in one control instead of two separate chips.
  const { primaryConfigs, foldedToggles, combinedEffortOption } = useMemo(() => {
    const toggles: SessionConfigOption[] = [];
    const primary: SessionConfigOption[] = [];
    for (const opt of orderedConfigs) {
      if (modeOption && isToggleConfigOption(opt)) toggles.push(opt);
      else primary.push(opt);
    }
    const pairedEffort = modelOption
      ? primary.find((opt) => isEffortConfigOption(opt))
      : undefined;
    const visiblePrimary = pairedEffort
      ? primary.filter((opt) => opt.id !== pairedEffort.id)
      : primary;
    return {
      primaryConfigs: visiblePrimary,
      foldedToggles: toggles,
      combinedEffortOption: pairedEffort,
    };
  }, [modeOption, modelOption, orderedConfigs]);

  const hasSendablePayload =
    Boolean(text.trim()) || attachments.length > 0 || pastedBlocks.length > 0 || quotes.length > 0;

  const handleSetConfig = async (option: SessionConfigOption, nextValue: string) => {
    if (!online || nextValue === option.current) return;
    try {
      await connection.store.getState().setConfig(session.id, option.id, nextValue);
    } catch (error) {
      reportDesktopError(describeActionError(error, copy.actionFailed, locale));
    }
  };

  const handleCycleMode = () => {
    if (!modeOption || modeOption.values.length < 2) return;
    const currentIndex = modeOption.values.findIndex((v) => v.value === modeOption.current);
    const nextEntry = modeOption.values[(currentIndex + 1) % modeOption.values.length];
    if (nextEntry) {
      void handleSetConfig(modeOption, nextEntry.value);
    }
  };

  type SlashStepResult =
    | { handled: true; ok: boolean }
    | { handled: false; text: string; immediate?: boolean };

  const handleLocalSlashCommand = async (): Promise<SlashStepResult> => {
    if (attachments.length > 0 || pastedBlocks.length > 0) {
      return { handled: false, text };
    }
    const resolution = resolveSlashExecution({
      text,
      commands,
      config: viewConfig,
      agent: session.agent,
      locale,
    });

    if (resolution.kind === "passthrough") {
      return { handled: false, text: resolution.text, immediate: resolution.immediate };
    }

    if (quotes.length > 0 && !(resolution.kind === "execute" && resolution.action === "clear_draft")) {
      return { handled: false, text };
    }

    if (resolution.kind === "error") {
      setSendError(resolution.message);
      return { handled: true, ok: false };
    }

    const actions = connection.store.getState();

    switch (resolution.action) {
      case "side": {
        if (resolution.args) {
          if (!online) {
            setSendError(copy.offlineSendBlocked, { connectionKind: "disconnect" });
            return { handled: true, ok: false };
          }
          await actions.askSide(session.id, resolution.args);
        }
        clearSubmitted(text);
        clearPendingSubmission();
        openInspectorTab(computerKey, session.id, { id: "side", kind: "side" });
        return { handled: true, ok: true };
      }

      case "new": {
        clearSubmitted(text);
        clearPendingSubmission();
        routerStore
          .getState()
          .openNewSession(computerKey, session.worktree?.source ?? session.cwd);
        return { handled: true, ok: true };
      }

      case "clear_draft": {
        clearSubmitted(text);
        clearPendingSubmission();
        clearQuotes();
        setPastedBlocks([]);
        revokeAttachmentPreviews(attachments);
        if (aliveRef.current) setAttachments([]);
        return { handled: true, ok: true };
      }

      case "stop": {
        clearSubmitted(text);
        clearPendingSubmission();
        if (isRunning && online) {
          await actions.cancel(session.id);
        }
        return { handled: true, ok: true };
      }

      case "fork": {
        if (!online) {
          setSendError(copy.offlineSendBlocked, { connectionKind: "disconnect" });
          return { handled: true, ok: false };
        }
        const forked = await actions.forkSession(session.id);
        clearSubmitted(text);
        clearPendingSubmission();
        routerStore.getState().openSession(computerKey, forked.id);
        return { handled: true, ok: true };
      }

      case "rename": {
        if (!online) {
          setSendError(copy.offlineSendBlocked, { connectionKind: "disconnect" });
          return { handled: true, ok: false };
        }
        const directTitle = resolution.args.trim();
        const nextTitle =
          directTitle ||
          (await dialogs.prompt(t("desktop.shell.renameSessionTitle"), {
            initial: sessionTitle(session),
            submitLabel: t("desktop.shell.save"),
            cancelLabel: t("desktop.shell.cancel"),
          }));
        if (nextTitle !== null && nextTitle.trim()) {
          await actions.rename(session.id, nextTitle.trim());
        }
        clearSubmitted(text);
        clearPendingSubmission();
        return { handled: true, ok: true };
      }

      case "changes": {
        clearSubmitted(text);
        clearPendingSubmission();
        openInspectorTab(computerKey, session.id, { id: "changes", kind: "changes" });
        return { handled: true, ok: true };
      }

      case "tasks":
      case "goal": {
        clearSubmitted(text);
        clearPendingSubmission();
        openInspectorTab(computerKey, session.id, { id: "tasks", kind: "tasks" });
        return { handled: true, ok: true };
      }

      case "context": {
        clearSubmitted(text);
        clearPendingSubmission();
        const used = viewUsage?.usedTokens ?? viewUsage?.tokens?.totalTokens;
        const win = viewUsage?.contextWindow;
        onSystemFeedback?.(
          used !== undefined && win
            ? `${t("desktop.composer.contextUsage")}: ${Math.round((used / win) * 100)}% (${used.toLocaleString()}/${win.toLocaleString()})`
            : copy.contextUsageNone,
        );
        return { handled: true, ok: true };
      }

      case "status": {
        clearSubmitted(text);
        clearPendingSubmission();
        const used = viewUsage?.usedTokens ?? viewUsage?.tokens?.totalTokens;
        const win = viewUsage?.contextWindow;
        const usageNote =
          used !== undefined && win
            ? ` · ${Math.round((used / win) * 100)}% (${used.toLocaleString()}/${win.toLocaleString()})`
            : "";
        onSystemFeedback?.(`${session.agent} · ${session.cwd}${usageNote}`);
        return { handled: true, ok: true };
      }

      case "commands": {
        clearSubmitted(text);
        clearPendingSubmission();
        const summary = commands.map((cmd) => `/${cmd.name}`).join(" · ");
        onSystemFeedback?.(`${copy.availableCommandsLabel}: ${summary}`);
        return { handled: true, ok: true };
      }

      case "settings": {
        clearSubmitted(text);
        clearPendingSubmission();
        const targetOption = resolution.optionId
          ? viewConfig.find((opt) => opt.id === resolution.optionId)
          : undefined;
        if (targetOption) {
          onSystemFeedback?.(
            `${formatConfigOptionLabel(targetOption, locale)}: ${configOptionDisplayLabel(targetOption, locale)}`,
          );
        } else if (orderedConfigs.length > 0) {
          onSystemFeedback?.(
            orderedConfigs
              .map(
                (opt) =>
                  `${formatConfigOptionLabel(opt, locale)}: ${configOptionDisplayLabel(opt, locale)}`,
              )
              .join(" · "),
          );
        } else {
          onSystemFeedback?.(copy.configSummaryEmpty);
        }
        return { handled: true, ok: true };
      }

      case "set_config": {
        const option = viewConfig.find((opt) => opt.id === resolution.optionId);
        if (!option || !resolution.resolvedValue) {
          setSendError(copy.actionFailed);
          return { handled: true, ok: false };
        }
        if (!online) {
          setSendError(copy.offlineSendBlocked, { connectionKind: "disconnect" });
          return { handled: true, ok: false };
        }
        if (resolution.resolvedValue !== option.current) {
          await actions.setConfig(session.id, option.id, resolution.resolvedValue);
        }
        clearSubmitted(text);
        clearPendingSubmission();
        if (resolution.followUpPrompt) {
          return { handled: false, text: resolution.followUpPrompt };
        }
        onSystemFeedback?.(
          `${formatConfigOptionLabel(option, locale)}: ${configValueDisplayName(
            option,
            option.values.find((entry) => entry.value === resolution.resolvedValue) ?? {
              value: resolution.resolvedValue,
              name: resolution.resolvedValue,
            },
            locale,
          )}`,
        );
        return { handled: true, ok: true };
      }
    }
  };

  /**
   * Immediately clears the composer on submit so typing stays instant and never duplicates
   * against the queue bar while images upload or RPC is in flight. If delivery fails later
   * and the composer is still empty, the unsent draft & attachments are restored safely.
   */
  const submitMessage = async (options?: { steerNow?: boolean; overrideText?: string }): Promise<boolean> => {
    const useOverride = options?.overrideText !== undefined;
    if (confirmingSend) return false;
    if (useOverride && sendingReview) return false;
    clearSendError();

    let effectiveText = options?.overrideText ?? text;
    let immediateCommand = false;

    if (
      !useOverride &&
      attachments.length === 0 &&
      pastedBlocks.length === 0 &&
      effectiveText.trimStart().startsWith("/")
    ) {
      try {
        const slashStep = await handleLocalSlashCommand();
        if (slashStep.handled) return slashStep.ok;
        effectiveText = slashStep.text;
        immediateCommand = Boolean(slashStep.immediate);
      } catch (error) {
        if (aliveRef.current) {
          setSendError(describeActionError(error, copy.actionFailed, locale), { source: error });
        }
        return false;
      }
    }

    const rawDraftText = text;
    const currentQuotes = useOverride ? [] : [...quotes];
    const currentAttachments = useOverride ? [] : [...attachments];
    const currentPasted = useOverride ? [] : [...pastedBlocks];

    if (
      !effectiveText.trim() &&
      currentQuotes.length === 0 &&
      currentAttachments.length === 0 &&
      currentPasted.length === 0
    ) {
      return false;
    }

    // Typing stays open while the link recovers; only sending waits for the synced session (as the web client).
    const current = connection.store.getState();
    if (current.status !== "online" || !current.ready[session.id]) {
      setSendError(copy.offlineSendBlocked, { connectionKind: "disconnect" });
      return false;
    }

    const composedText =
      currentQuotes.length > 0 ? composeTextWithQuotes(currentQuotes, effectiveText) : effectiveText;
    const sendNow = Boolean(options?.steerNow || immediateCommand);
    const liveSession = current.sessions[session.id] ?? session;
    const willQueue =
      !sendNow &&
      (liveSession.state === "running" ||
        liveSession.state === "waiting" ||
        (liveSession.queue?.length ?? 0) > 0 ||
        queueItems.length > 0);

    // U1 Retry Idempotency: keep prior pending submission reference before clearing the composer.
    const priorPending = useOverride
      ? reviewPendingSubmissionRef.current?.submission
      : composerPendingSubmissions.getState().read(draftKey);
    const provisionalId = crypto.randomUUID();
    const baselineView = current.views[session.id] ?? emptyView(session.id);
    const baselineLastSeq = baselineView.lastSeq;
    const baselineTailItemId = lastConfirmedItemId(baselineView);

    const removeUploadingEntry = (id: string) => {
      if (!aliveRef.current) return;
      setUploadingEntries((prev) =>
        prev.some((entry) => entry.clientMessageId === id)
          ? prev.filter((entry) => entry.clientMessageId !== id)
          : prev,
      );
    };

    const releaseAttachments = (items: readonly ComposerAttachment[], revoke: boolean) => {
      for (const item of items) inFlightAttachmentsRef.current.delete(item);
      if (revoke && items.length > 0) revokeAttachmentPreviews(items);
    };

    const restoreDraftIfEmpty = (
      snapshot: {
        clientMessageId: string;
        fingerprint: string;
        rawDraftText: string;
        quotes: readonly ComposerQuoteItem[];
        pastedBlocks: readonly PastedTextBlock[];
        attachments: readonly ComposerAttachment[];
        baselineLastSeq: number;
        baselineTailItemId?: string;
      },
      submission?: PendingSubmission,
    ): boolean => {
      const currentDraftText = composerDrafts.getState().read(draftKey);
      const isEmpty =
        !currentDraftText &&
        quotesRef.current.length === 0 &&
        pastedBlocksRef.current.length === 0 &&
        attachmentsRef.current.length === 0;
      if (!isEmpty) {
        releaseAttachments(snapshot.attachments, true);
        return false;
      }
      composerDrafts.getState().update(draftKey, snapshot.rawDraftText);
      if (aliveRef.current) {
        if (snapshot.quotes.length > 0) setQuotes([...snapshot.quotes]);
        if (snapshot.pastedBlocks.length > 0) setPastedBlocks([...snapshot.pastedBlocks]);
        if (snapshot.attachments.length > 0) {
          releaseAttachments(snapshot.attachments, false);
          setAttachments([...snapshot.attachments]);
        }
      } else {
        releaseAttachments(snapshot.attachments, true);
      }
      submittedDraftRef.current = snapshot;
      if (submission) setPendingSubmission(submission);
      return true;
    };

    const deferClearUntilConfirmed = multiClientDesktop && !useOverride;
    const clearDeferredDraft = () => {
      clearSubmitted(rawDraftText);
      if (currentQuotes.length > 0) {
        setQuotes((prev) => prev.filter((item) => !currentQuotes.includes(item)));
      }
      if (currentPasted.length > 0) {
        setPastedBlocks((prev) => prev.filter((item) => !currentPasted.includes(item)));
      }
      if (currentAttachments.length > 0) {
        setAttachments((prev) => prev.filter((item) => !currentAttachments.includes(item)));
        revokeAttachmentPreviews(currentAttachments);
      }
    };

    if (useOverride) {
      setSendingReview(true);
    } else if (deferClearUntilConfirmed) {
      // Wait for host confirmation before clearing input or showing a message bubble so an
      // externally locked Codex session degrades cleanly with the user's draft intact.
      setConfirmingSend(true);
    } else {
      // Clear composer synchronously on submit so the user gets instant send feedback
      // and never sees the same message in both the queue bar and the input box.
      for (const item of currentAttachments) inFlightAttachmentsRef.current.add(item);
      clearSubmitted(rawDraftText);
      clearPendingSubmission();
      if (currentQuotes.length > 0) {
        setQuotes((prev) => prev.filter((item) => !currentQuotes.includes(item)));
      }
      if (currentPasted.length > 0) {
        setPastedBlocks((prev) => prev.filter((item) => !currentPasted.includes(item)));
      }
      if (currentAttachments.length > 0) {
        setAttachments((prev) => prev.filter((item) => !currentAttachments.includes(item)));
      }
      if (currentAttachments.length > 0 || willQueue) {
        const imageCount = currentAttachments.filter((a) => a.mimeType.startsWith("image/")).length;
        setUploadingEntries((prev) => [
          ...prev,
          {
            clientMessageId: provisionalId,
            text: composedText.trim(),
            images: imageCount,
            ...(currentAttachments.length > 0 ? { attachments: currentAttachments.length } : {}),
            pending: true,
            willQueue,
          },
        ]);
      }
    }

    let resolvedClientMessageId: string = provisionalId;
    try {
      const blocks = await buildPromptContentBlocks({
        text: composedText,
        pastedBlocks: currentPasted,
        attachments: currentAttachments,
        capabilities: agentCapabilities,
        uploadDir: session.cwd,
        uploadCache: uploadCacheRef.current,
        callUpload: (params, timeoutMs) =>
          connection.link.call("fs.upload", params, timeoutMs),
        locale,
      });

      if (blocks.length === 0) {
        removeUploadingEntry(provisionalId);
        if (!deferClearUntilConfirmed) releaseAttachments(currentAttachments, true);
        return false;
      }

      const { submission } = resolveSubmissionId(
        priorPending,
        blocks,
        () => provisionalId,
      );
      resolvedClientMessageId = submission.clientMessageId;

      const draftSnapshot = useOverride
        ? undefined
        : {
            clientMessageId: submission.clientMessageId,
            fingerprint: submission.fingerprint,
            rawDraftText,
            quotes: currentQuotes,
            pastedBlocks: currentPasted,
            attachments: currentAttachments,
            baselineLastSeq,
            baselineTailItemId,
          };
      if (useOverride) {
        reviewPendingSubmissionRef.current = {
          submission,
          baselineLastSeq,
          baselineTailItemId,
        };
        setHasReviewPending(true);
      } else {
        submittedDraftRef.current = draftSnapshot;
        setPendingSubmission(submission);
      }

      sessionUiStore.getState().requestFollow(sessionKey);

      // Serialize store.send dispatch so rapid back-to-back submissions preserve order.
      const prevDispatch = sendChainRef.current;
      let releaseChain!: () => void;
      sendChainRef.current = new Promise<void>((resolve) => {
        releaseChain = resolve;
      });
      await prevDispatch.catch(() => {});

      let externalLockHit: { reason?: string } | undefined;
      let sendPromise: Promise<Awaited<ReturnType<typeof current.send>>>;
      try {
        removeUploadingEntry(provisionalId);
        sendPromise = connection.store.getState().send(session.id, blocks, {
          now: sendNow,
          ...(session.agent === "codex" && isRunning && sendNow ? { steer: true } : {}),
          clientMessageId: submission.clientMessageId,
          ...(multiClientDesktop
            ? {
                confirmBeforeShow: true,
                onExternalLock: (reason) => {
                  externalLockHit = { reason };
                },
              }
            : {}),
        });
      } finally {
        releaseChain();
      }

      const delivery = await sendPromise;

      if (delivery === "failed") {
        const failedState = connection.store.getState();
        const lockRejection =
          externalLockHit ??
          (failedState.externalLockRejections?.[session.id]?.clientMessageId === submission.clientMessageId
            ? { reason: failedState.externalLockRejections[session.id]?.reason }
            : undefined);
        if (lockRejection) {
          if (useOverride) {
            reviewPendingSubmissionRef.current = undefined;
            setHasReviewPending(false);
          } else {
            if (!deferClearUntilConfirmed && draftSnapshot) {
              restoreDraftIfEmpty(draftSnapshot);
            }
            if (submittedDraftRef.current?.clientMessageId === submission.clientMessageId) {
              submittedDraftRef.current = undefined;
            }
            clearPendingSubmission();
          }
          clearSendError();
          if (aliveRef.current) {
            setExternalLockFallback({ sessionId: session.id, reason: lockRejection.reason });
          }
          return false;
        }
        const failedView = failedState.views[session.id];
        const failedSession = failedState.sessions[session.id];
        const alreadyConfirmed = isSubmissionConfirmedByHost(
          failedView,
          failedSession?.queue,
          submission.clientMessageId,
          {
            fingerprint: submission.fingerprint,
            baselineLastSeq,
            baselineTailItemId,
          },
        );
        if (alreadyConfirmed) {
          removeConfirmedFailure(submission.clientMessageId);
          if (deferClearUntilConfirmed) {
            clearDeferredDraft();
          } else {
            releaseAttachments(currentAttachments, true);
          }
          if (useOverride) {
            reviewPendingSubmissionRef.current = undefined;
            setHasReviewPending(false);
          } else {
            if (submittedDraftRef.current?.clientMessageId === submission.clientMessageId) {
              submittedDraftRef.current = undefined;
            }
            clearPendingSubmission();
          }
          clearSendErrorForSubmission(submission.clientMessageId);
          return true;
        }
        if (draftSnapshot && !deferClearUntilConfirmed) {
          restoreDraftIfEmpty(draftSnapshot, submission);
        }
        const localId = `local-${submission.clientMessageId}`;
        const failedIdx = failedView?.index?.[localId];
        const failedItem =
          failedIdx !== undefined
            ? failedView?.items?.[failedIdx]
            : failedView?.items?.find((entry) => entry.id === localId);
        if (failedItem?.kind === "user" && failedItem.failed && failedState.outbox[submission.clientMessageId]) {
          // The durable row already explains this failure. Do not pin a duplicate below the input.
          return false;
        }
        if (aliveRef.current) {
          const failureSource =
            failedItem?.kind === "user"
              ? failedItem.failureCode
                ? RpcError.app(failedItem.failureCode as AppErrorCode, failedItem.failureReason ?? "")
                : failedItem.failureReason
              : undefined;
          setSendError(
            failureSource
              ? describeActionError(failureSource, copy.sendFailedKept, locale)
              : copy.sendFailedKept,
            {
              source: failureSource,
              clientMessageId: submission.clientMessageId,
              lastSeqAtError: failedView?.lastSeq ?? baselineLastSeq,
            },
          );
        }
        return false;
      }

      if (deferClearUntilConfirmed) {
        clearDeferredDraft();
      } else {
        releaseAttachments(currentAttachments, true);
      }
      if (useOverride) {
        reviewPendingSubmissionRef.current = undefined;
        setHasReviewPending(false);
      } else {
        if (submittedDraftRef.current?.clientMessageId === submission.clientMessageId) {
          submittedDraftRef.current = undefined;
        }
        clearPendingSubmission();
      }
      if (aliveRef.current && externalLockFallback) setExternalLockFallback(null);
      return true;
    } catch (error) {
      removeUploadingEntry(provisionalId);
      if (!useOverride && !deferClearUntilConfirmed) {
        restoreDraftIfEmpty({
          clientMessageId: resolvedClientMessageId,
          fingerprint: "",
          rawDraftText,
          quotes: currentQuotes,
          pastedBlocks: currentPasted,
          attachments: currentAttachments,
          baselineLastSeq,
          baselineTailItemId,
        });
      }
      if (aliveRef.current) {
        setSendError(describeActionError(error, copy.sendFailedKept, locale), { source: error });
      }
      return false;
    } finally {
      if (useOverride && aliveRef.current) setSendingReview(false);
      if (deferClearUntilConfirmed && aliveRef.current) setConfirmingSend(false);
    }
  };

  const handleSubmitReviews = async () => {
    if (reviews.length === 0 || sendingReview) return;
    const prompt = formatDiffReviewPrompt(reviews);
    if (!prompt) return;
    if (await submitMessage({ overrideText: prompt })) {
      diffReviewStore.getState().clearSession(reviewKey);
    }
  };

  const handleEditQueued = async (entry: QueueEntry) => {
    try {
      const taken = await connection.store.getState().takeQueued(session.id, entry.clientMessageId);
      const restored = taken
        ? restoreComposerDraftFromBlocks(taken)
        : { text: entry.text, attachments: [] };
      if (!aliveRef.current) return;
      if (restored.text) {
        setText((curr) => (curr.trim() ? `${curr}\n\n${restored.text}` : restored.text));
      }
      if (restored.attachments.length > 0) {
        setAttachments((prev) => [...prev, ...restored.attachments]);
      }
      if (restored.text || restored.attachments.length > 0) {
        clearSendError();
      }
    } catch (error) {
      reportDesktopError(describeActionError(error, copy.actionFailed, locale));
    }
  };

  const handleCancel = () => {
    reportOnFailure(connection.store.getState().cancel(session.id));
  };

  const handleForkAndContinue = async () => {
    if (forking || !online) return;
    setForking(true);
    try {
      const forked = await connection.store.getState().forkSession(session.id);
      const forkedDraftKey = draftKeyFor(computerKey, forked.id);
      const unsentText = composerDrafts.getState().read(draftKey);
      const unsentPasted = composerPastedDrafts.getState().read(draftKey);
      const unsentAttachments = composerAttachments.getState().read(draftKey);
      const unsentQuotes = composerQuotes.getState().read(draftKey);
      if (
        unsentText ||
        unsentPasted.length > 0 ||
        unsentAttachments.length > 0 ||
        unsentQuotes.length > 0
      ) {
        if (unsentText) composerDrafts.getState().update(forkedDraftKey, unsentText);
        if (unsentPasted.length > 0) composerPastedDrafts.getState().update(forkedDraftKey, unsentPasted);
        if (unsentAttachments.length > 0) composerAttachments.getState().update(forkedDraftKey, unsentAttachments);
        if (unsentQuotes.length > 0) composerQuotes.getState().update(forkedDraftKey, unsentQuotes);
        composerDrafts.getState().update(draftKey, "");
        composerPastedDrafts.getState().clear(draftKey);
        composerAttachments.getState().clear(draftKey);
        composerQuotes.getState().clear(draftKey);
        composerPendingSubmissions.getState().clear(draftKey);
      }
      if (aliveRef.current) setExternalLockFallback(null);
      routerStore.getState().openSession(computerKey, forked.id);
    } catch (error) {
      reportDesktopError(describeActionError(error, copy.actionFailed, locale));
    } finally {
      if (aliveRef.current) setForking(false);
    }
  };

  const handleRecheckLock = async () => {
    if (rechecking || !online) return;
    setRechecking(true);
    try {
      await connection.store.getState().takeover(session.id);
      if (aliveRef.current) setExternalLockFallback(null);
    } catch (error) {
      reportDesktopError(describeActionError(error, copy.actionFailed, locale));
    } finally {
      if (aliveRef.current) setRechecking(false);
    }
  };

  const handleMoveQueuedUp = async (index: number) => {
    if (index <= 0) return;
    const ids = queueItems.map((item) => item.clientMessageId);
    const swapped = [...ids];
    const tmp = swapped[index - 1]!;
    swapped[index - 1] = swapped[index]!;
    swapped[index] = tmp;
    try {
      await connection.store.getState().reorderQueue(session.id, swapped);
    } catch (error) {
      reportDesktopError(error);
    }
  };

  return (
    <div className="ls-composer-shell">
      <div className="ls-composer-inner">
        {/* Batch code-review comments banner */}
        {reviews.length > 0 && (
          <div className="ls-composer-review-bar">
            <span className="ls-composer-review-bar__label">
              {t("desktop.timeline.submitReview", { count: reviews.length })}
            </span>
            <div className="ls-composer-review-bar__actions">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => diffReviewStore.getState().clearSession(reviewKey)}
              >
                {copy.clearReviews}
              </Button>
              <Button
                variant="primary"
                size="sm"
                leadingIcon="send-to-agent"
                disabled={sendingReview}
                onClick={() => void handleSubmitReviews()}
              >
                {t("desktop.composer.send")}
              </Button>
            </div>
          </div>
        )}

        {/* Editable queued follow-ups bar (`shownQueue`) */}
        {queueItems.length > 0 && (
          <div className="ls-composer-queue-bar">
            <div className="ls-composer-queue-head">
              <span>{t("desktop.composer.queuedCount", { count: queueItems.length })}</span>
              {externalLocked && (
                <span className="ls-composer-queue-hint">
                  {isRunning ? copy.codexDesktopQueueRunningHint : copy.codexDesktopQueueIdleHint}
                </span>
              )}
            </div>
            {queueItems.map((entry, idx) => (
              <div key={entry.clientMessageId} className="ls-composer-queue-row">
                <DesktopIcon name="clock" size="xs" />
                <span className="ls-composer-queue-text">
                  {formatQueuedEntrySummary(entry, locale)}
                </span>
                {!entry.pending && (
                  <>
                    {!externalLocked && (
                      <Tooltip content={t("desktop.composer.sendNow")}>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={!online}
                          onClick={() =>
                            reportOnFailure(connection.store
                              .getState()
                              .sendQueuedNow(session.id, entry.clientMessageId))
                          }
                        >
                          {t("desktop.composer.sendNow")}
                        </Button>
                      </Tooltip>
                    )}
                    <Tooltip content={t("desktop.composer.editQueued")}>
                      <IconButton
                        icon="edit"
                        size="icon-sm"
                        label={t("desktop.composer.editQueued")}
                        disabled={!online}
                        onClick={() => void handleEditQueued(entry)}
                      />
                    </Tooltip>
                    {idx > 0 && (
                      <Tooltip content={t("desktop.composer.moveUp")}>
                        <IconButton
                          icon="chevron-up"
                          size="icon-sm"
                          label={t("desktop.composer.moveUp")}
                          disabled={!online}
                          onClick={() => void handleMoveQueuedUp(idx)}
                        />
                      </Tooltip>
                    )}
                    <Tooltip content={t("desktop.composer.removeQueued")}>
                      <IconButton
                        icon="close"
                        size="icon-sm"
                        label={t("desktop.composer.removeQueued")}
                        disabled={!online}
                        onClick={() =>
                          reportOnFailure(connection.store
                            .getState()
                            .unqueue(session.id, entry.clientMessageId))
                        }
                      />
                    </Tooltip>
                  </>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Live running subagents status pill (shown only when running > 0) */}
        {hasStatusPills && (
          <div className="ls-composer-status-pills">
            {turnMode &&
              (turnMode === "swarm" ? (
                <button
                  type="button"
                  className="ls-status-pill"
                  data-mode={turnMode}
                  data-testid="composer-swarm-pill"
                  onClick={() => toggleSwarmInspectorTab(computerKey, session.id)}
                >
                  <StatusDot tone="running" />
                  <span>{turnModeLabel(turnMode, locale)}</span>
                </button>
              ) : (
                <span className="ls-status-pill" data-mode={turnMode}>
                  <StatusDot tone="running" />
                  <span>{turnModeLabel(turnMode, locale)}</span>
                </span>
              ))}
            {pill.running > 0 && (
            <button
              type="button"
              className="ls-status-pill"
              onClick={() => {
                if (pill.count === 1 && pill.latestItemId) {
                  openSubagentInInspector(computerKey, session.id, {
                    toolCallId: pill.latestItemId,
                    title: subagentDisplay({ name: pill.latestName, agentType: pill.latestAgent }, locale).title,
                    agent: pill.latestAgent,
                  });
                } else {
                  openInspectorTab(computerKey, session.id, {
                    id: "new-tab",
                    kind: "new-tab",
                  });
                }
              }}
            >
              <StatusDot tone="running" />
              <span>
                {copy.subagentsPillLabel(
                  pill.count,
                  pill.running,
                )}
              </span>
            </button>
            )}
          </div>
        )}

        {/* Optimistic attachment upload progress bar for immediate (non-queued) sends */}
        {directUploads.length > 0 && (
          <div className="ls-composer-upload-bar" data-testid="composer-upload-bar">
            {directUploads.map((entry) => (
              <div key={entry.clientMessageId} className="ls-composer-queue-row">
                <DesktopIcon name="spinner" size="xs" />
                <span className="ls-composer-queue-text">
                  {copy.uploadingPromptLabel} · {formatQueuedEntrySummary(entry, locale)}
                </span>
              </div>
            ))}
          </div>
        )}

        {/* Handoff takeover banner (Claude terminal) or degraded external-lock fallback banner (after Codex send rejection) */}
        {handoffDriven || showExternalLockBanner ? (
          <div className="ls-composer-box ls-composer-box--banner">
            <span className="ls-composer-banner__text">
              {showExternalLockBanner
                ? externalLockFallback?.reason ||
                  (isRunning ? copy.codexLockedRunningBanner : copy.codexLockedIdleBanner)
                : copy.desktopDrivenBanner}
            </span>
            {showExternalLockBanner ? (
              <div className="ls-composer-banner__actions">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!online || rechecking || forking}
                  onClick={() => void handleRecheckLock()}
                >
                  {copy.recheckUnlock}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!online || forking}
                  onClick={() => void handleForkAndContinue()}
                >
                  {copy.forkAndContinue}
                </Button>
              </div>
            ) : (
              <Button
                variant="primary"
                size="sm"
                disabled={!online}
                onClick={() => reportOnFailure(connection.store.getState().takeover(session.id))}
              >
                {t("desktop.composer.takeover")}
              </Button>
            )}
          </div>
        ) : (
          <ComposerBox
            value={text}
            onChange={(next) => {
              setText(next);
              clearSendError();
            }}
            placeholder={isRunning ? busyPlaceholder : copy.composerPlaceholder}
            textareaAriaLabel={t("desktop.composer.placeholder")}
            connection={connection}
            cwd={session.cwd}
            commands={commands}
            getPromptHistory={getPromptHistory}
            attachments={attachments}
            onAddAttachments={(added) => {
              setAttachments((prev) => [...prev, ...added]);
              clearSendError();
            }}
            onRemoveAttachment={(id) => {
              setAttachments((prev) => {
                const target = prev.find((item) => item.id === id);
                if (target) revokeAttachmentPreviews([target]);
                return prev.filter((item) => item.id !== id);
              });
              clearSendError();
            }}
            pastedBlocks={pastedBlocks}
            onAddPastedBlock={(block) => {
              setPastedBlocks((prev) => [...prev, block]);
              clearSendError();
            }}
            onExpandPastedBlock={(id) => {
              const target = pastedBlocks.find((b) => b.id === id);
              if (!target) return;
              setPastedBlocks((prev) => prev.filter((b) => b.id !== id));
              setText((curr) => (curr ? `${curr}\n${target.text}` : target.text));
              clearSendError();
            }}
            onRemovePastedBlock={(id) => {
              setPastedBlocks((prev) => prev.filter((b) => b.id !== id));
              clearSendError();
            }}
            quotes={quotes}
            onExpandQuote={(id) => {
              const target = quotes.find((q) => q.id === id);
              if (!target) return;
              removeQuote(id);
              const md = quoteMarkdown(target.text);
              if (md) {
                setText((curr) => (curr.trim() ? `${md}\n\n${curr}` : `${md}\n\n`));
              }
              clearSendError();
            }}
            onRemoveQuote={(id) => {
              removeQuote(id);
              clearSendError();
            }}
            onSubmit={(options) => void submitMessage(options)}
            onCycleMode={modeOption ? handleCycleMode : undefined}
            onCancel={isRunning && online ? handleCancel : undefined}
            leftControls={
              <>
                {!modelOption && modelSnapshot.cached && online ? (
                  <button
                    type="button"
                    className="ls-composer-chip ls-composer-chip--cached"
                    disabled={modelsRefreshing}
                    title={
                      modelSnapshot.canLaunch
                        ? copy.modelsOfflineLaunchHint
                        : copy.modelsCachedRefreshHint
                    }
                    onClick={() => refreshModelsAndQuotas(true)}
                  >
                    {modelsRefreshing ? (
                      <DesktopIcon name="spinner" size="xs" />
                    ) : (
                      <AgentMark agent={session.agent} size={13} />
                    )}
                    <span>
                      {modelsRefreshing ? copy.fetchingModels : copy.modelsNotRunningAction}
                    </span>
                    {!modelsRefreshing ? (
                      <DesktopIcon
                        name="refresh"
                        size="xs"
                        className="ls-composer-chip__refresh-icon"
                      />
                    ) : null}
                  </button>
                ) : null}

                {primaryConfigs.map((option) =>
                  isToggleConfigOption(option) ? (
                    <SessionConfigToggleChip
                      key={option.id}
                      option={option}
                      locale={locale}
                      disabled={!online || option.values.length <= 1}
                      onToggle={(nextOn) => void handleSetConfig(option, nextOn ? "on" : "off")}
                    />
                  ) : (
                    <Fragment key={option.id}>
                      <SessionConfigChipMenu
                        agent={session.agent}
                        modelLabel={activeModelLabel}
                        modelSwitch={inlineModelSwitch}
                        combinedEffort={
                          option.category === "model" && combinedEffortOption
                            ? {
                                option: combinedEffortOption,
                                locale,
                                fastToggle: fastToggleOption,
                                onSelectFastValue: fastToggleOption
                                  ? (nextVal) => void handleSetConfig(fastToggleOption, nextVal)
                                  : undefined,
                                onSelect: (nextVal) =>
                                  void handleSetConfig(combinedEffortOption, nextVal),
                              }
                            : undefined
                        }
                        fastToggle={fastToggleOption}
                        onSelectFastValue={
                          fastToggleOption
                            ? (nextVal) => void handleSetConfig(fastToggleOption, nextVal)
                            : undefined
                        }
                        option={option}
                        toggles={option.id === modeOption?.id ? foldedToggles : undefined}
                        togglesLabel={t("desktop.composer.modeToggles")}
                        refreshLabel={copy.refreshModels}
                        quotas={option.category === "model" ? modelQuotas : undefined}
                        cached={option.category === "model" ? modelSnapshot.cached : undefined}
                        cachedAt={option.category === "model" ? modelSnapshot.cachedAt : undefined}
                        canLaunch={option.category === "model" ? modelSnapshot.canLaunch : undefined}
                        refreshing={option.category === "model" ? modelsRefreshing : undefined}
                        locale={locale}
                        disabled={
                          !online ||
                          (option.values.length <= 1 &&
                            !(option.category === "model" && combinedEffortOption) &&
                            !(option.id === modeOption?.id && foldedToggles.length > 0))
                        }
                        onOpen={
                          option.category === "model" && online
                            ? () => refreshModelsAndQuotas(false)
                            : undefined
                        }
                        onRefresh={
                          option.category === "model" && online
                            ? () => refreshModelsAndQuotas(true)
                            : undefined
                        }
                        onSelect={(val) => void handleSetConfig(option, val)}
                        onToggleOption={(toggleOpt, nextOn) =>
                          void handleSetConfig(toggleOpt, nextOn ? "on" : "off")
                        }
                      />
                      {option.category === "model" && modelSnapshot.cached && online ? (
                        <CachedModelsRefreshChip
                          label={
                            option.values.length <= 1
                              ? copy.modelsNotRunningAction
                              : copy.cachedModelsChip
                          }
                          fetchingLabel={copy.fetchingModels}
                          title={
                            modelSnapshot.canLaunch
                              ? copy.modelsOfflineLaunchHint
                              : copy.modelsCachedRefreshHint
                          }
                          refreshing={modelsRefreshing}
                          onRefresh={() => refreshModelsAndQuotas(true)}
                        />
                      ) : null}
                    </Fragment>
                  ),
                )}
              </>
            }
            rightControls={
              <>
                <ContextUsageRing usage={viewUsage} label={t("desktop.composer.contextUsage")} />

                {isRunning && (
                  <Tooltip content={t("desktop.composer.stop")}>
                    <button
                      type="button"
                      className="ls-composer-send-btn"
                      data-stop="true"
                      aria-label={t("desktop.composer.stop")}
                      disabled={!online}
                      onClick={handleCancel}
                    >
                      <DesktopIcon name="stop-square" size="sm" />
                    </button>
                  </Tooltip>
                )}

                {isRunning && hasSendablePayload && !externalLocked && (
                  <Tooltip
                    content={canSteer ? t("desktop.composer.steer") : copy.interruptSendLabel}
                    shortcut={steerShortcut}
                  >
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={confirmingSend}
                      onClick={() => void submitMessage({ steerNow: true })}
                    >
                      {canSteer ? t("desktop.composer.steer") : copy.interruptSendLabel}
                    </Button>
                  </Tooltip>
                )}

                <Tooltip
                  content={isRunning ? t("desktop.composer.queue") : t("desktop.composer.send")}
                  shortcut={sendShortcut}
                >
                  <button
                    type="button"
                    className="ls-composer-send-btn"
                    aria-label={isRunning ? t("desktop.composer.queue") : t("desktop.composer.send")}
                    disabled={!hasSendablePayload || confirmingSend}
                    onClick={() => void submitMessage()}
                  >
                    <DesktopIcon name={confirmingSend ? "spinner" : "arrow-up"} size="sm" />
                  </button>
                </Tooltip>
              </>
            }
          />
        )}

        {sendError && (
          <div className="ls-composer-send-error" role="alert">
            {sendError}
          </div>
        )}
      </div>
    </div>
  );
});

/**
 * Mandatory E2E contract (`apps/windows/scripts/model-ui-e2e.mjs`):
 * - Trigger: `button.composer-chip[data-category={option.category}]`
 * - Menu popup: `.composer-chip-menu[data-state="open"]`
 * - Option row: `[role="menuitemradio"]` -> `<span className="composer-chip-option"><span>{label}</span>...</span>`
 */
function SessionConfigChipMenu({
  agent,
  modelLabel,
  modelSwitch,
  combinedEffort,
  fastToggle,
  onSelectFastValue,
  option,
  toggles,
  togglesLabel,
  refreshLabel,
  quotas,
  cached,
  cachedAt,
  canLaunch,
  refreshing,
  locale,
  disabled,
  onOpen,
  onRefresh,
  onSelect,
  onToggleOption,
}: {
  agent: string;
  modelLabel?: string;
  modelSwitch?: EffortInlineModelSwitch;
  combinedEffort?: CombinedEffortConfig;
  fastToggle?: SessionConfigOption;
  onSelectFastValue?: (value: string) => void;
  option: SessionConfigOption;
  toggles?: readonly SessionConfigOption[];
  togglesLabel?: string;
  refreshLabel?: string;
  quotas?: readonly ModelQuotaGroup[];
  cached?: boolean;
  cachedAt?: number;
  canLaunch?: boolean;
  refreshing?: boolean;
  locale: Locale;
  disabled: boolean;
  onOpen?: () => void;
  onRefresh?: () => void;
  onSelect: (value: string) => void;
  onToggleOption?: (toggle: SessionConfigOption, nextOn: boolean) => void;
}) {
  if (option.category === "model") {
    const heading = formatConfigOptionLabel(option, locale);
    const defaultBadgeLabel = formatOptionValueName("default", locale);
    const entries = option.values.map((entry) => ({
      value: entry.value,
      label: configValueDisplayName(option, entry, locale),
      description: formatConfigValueHint(option, entry.value, locale),
      badge: entry.badge,
      group: entry.group,
      isDefault: entry.value === "default",
    }));
    return (
      <ComposerModelPicker
        agent={agent}
        locale={locale}
        menuClassName="composer-chip-menu"
        optionClassName="composer-chip-option"
        triggerClassName="composer-chip ls-composer-chip"
        triggerAriaLabel={heading}
        dataCategory={option.category}
        heading={heading}
        currentValue={option.current}
        currentLabel={configOptionDisplayLabel(option, locale)}
        entries={entries}
        quotas={quotas}
        cached={cached}
        cachedAt={cachedAt}
        canLaunch={canLaunch}
        refreshing={refreshing}
        disabled={disabled}
        defaultBadgeLabel={defaultBadgeLabel}
        refreshLabel={refreshLabel}
        effort={combinedEffort}
        onRefresh={onRefresh ?? onOpen}
        onOpen={onOpen}
        onSelect={onSelect}
      />
    );
  }

  if (isEffortConfigOption(option)) {
    return (
      <ComposerEffortPicker
        agent={agent}
        modelLabel={modelLabel}
        modelSwitch={modelSwitch}
        fastToggle={fastToggle}
        onSelectFastValue={onSelectFastValue}
        menuClassName="composer-chip-menu"
        triggerClassName="composer-chip ls-composer-chip"
        option={option}
        locale={locale}
        disabled={disabled}
        onSelect={onSelect}
      />
    );
  }

  return (
    <ComposerModePicker
      menuClassName="composer-chip-menu"
      optionClassName="composer-chip-option"
      triggerClassName="composer-chip ls-composer-chip"
      option={option}
      toggles={toggles}
      togglesLabel={togglesLabel}
      locale={locale}
      disabled={disabled}
      onSelect={onSelect}
      onToggleOption={onToggleOption}
    />
  );
}

/** Direct one-click toggle chip when a binary option (e.g. Plan / Fast) appears without a parent Mode menu. */
function SessionConfigToggleChip({
  option,
  locale,
  disabled,
  onToggle,
}: {
  option: SessionConfigOption;
  locale: Locale;
  disabled: boolean;
  onToggle: (nextOn: boolean) => void;
}) {
  const isOn = option.current === "on";
  const label = formatConfigOptionLabel(option, locale);
  const hint =
    formatConfigValueHint(option, "on", locale) ??
    formatConfigOptionDescription(option, locale);
  const iconName = configCategoryIcon(option.category, option.current, option.id);

  return (
    <Tooltip content={hint ? `${label} — ${hint}` : label}>
      <button
        type="button"
        className="composer-chip ls-composer-chip"
        data-category={option.category}
        data-active={isOn ? "true" : undefined}
        aria-pressed={isOn}
        aria-label={label}
        disabled={disabled}
        onClick={() => onToggle(!isOn)}
      >
        <DesktopIcon name={iconName} size="xs" />
        <span>{label}</span>
      </button>
    </Tooltip>
  );
}

function ContextUsageRing({
  usage,
  label,
}: {
  usage: SessionView["usage"];
  label: string;
}) {
  const used = usage?.usedTokens ?? usage?.tokens?.totalTokens;
  const total = usage?.contextWindow;
  if (used === undefined || !total || total <= 0) return null;

  const pct = Math.min(100, Math.max(0, Math.round((used / total) * 100)));
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - pct / 100);
  const strokeColor =
    pct >= 90
      ? "var(--ls-danger)"
      : pct >= 75
        ? "var(--ls-waiting)"
        : "var(--ls-accent)";

  return (
    <Tooltip
      content={`${label}: ${pct}% (${used.toLocaleString()} / ${total.toLocaleString()})`}
    >
      <span className="ls-context-ring" aria-label={`${label} ${pct}%`}>
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <circle
            cx="7"
            cy="7"
            r={radius}
            fill="none"
            stroke="var(--ls-border-strong)"
            strokeWidth="1.75"
          />
          <circle
            cx="7"
            cy="7"
            r={radius}
            fill="none"
            stroke={strokeColor}
            strokeWidth="1.75"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            strokeLinecap="round"
            transform="rotate(-90 7 7)"
          />
        </svg>
        <span>{pct}%</span>
      </span>
    </Tooltip>
  );
}
