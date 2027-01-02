import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  UPLOAD_CHUNK_RAW_BYTES,
  MAX_INLINE_BYTES,
  UPLOAD_TIMEOUT_MS,
  attachmentsNeedUpload as coreAttachmentsNeedUpload,
  buildPromptContentBlocks as coreBuildPromptContentBlocks,
  buildSlashCommands,
  computeSubmissionFingerprint,
  connectionErrorKind,
  extractSlashQuery,
  formatActionError,
  formatConfigOptionLabel,
  formatConfigValueHint,
  formatConfigValueLabel,
  formatModelChipLabel,
  formatModelListItem,
  formatOptionValueName as coreFormatOptionValueName,
  isRiskyConfigValue,
  isUtf8TextBytes,
  matchSlashCommands,
  newSessionSlashCommands,
  normalizeSlashText,
  parseFileLink,
  parseSlashCommand,
  presentError,
  proposedPlan,
  resolveSlashExecution,
  restoreDraftFromBlocks,
  sideCommandName,
  toolCommand,
  toolLabel,
  toolLabelText,
  toolOutput,
  userMessageView,
  type ClientActions,
  type ClientState,
  type ComposerAttachmentInput,
  type ConnectionErrorKind,
  type QueueEntry,
  type SessionView,
  type SlashCommandSpec,
  type TimelineItem,
  type ToolItem,
  type UploadCall,
  type WorkflowRecords,
} from "@linkshell/client-core";
import type {
  AgentCapabilities,
  AgentInfo,
  ContentBlock,
  SessionConfigOption,
  SubagentInfo,
  Workflow,
} from "@linkshell/wire";
import {
  readDesktopClipboardFileBytes,
  type DesktopClipboardFile,
} from "@/bridge";
import {
  DESKTOP_LOCAL,
  engine,
  fileToBase64,
  getDesktopLocale,
  reportDesktopError,
  useI18n,
  type Connection,
  type Locale,
} from "@/core";
import type { PastedTextBlock } from "@/core";
import type { DesktopIconName } from "@/icons";
import { openFileTabInInspector } from "../inspector/inspector-tabs-store";

export {
  UPLOAD_TIMEOUT_MS,
  formatConfigOptionLabel,
  formatConfigValueHint,
  isRiskyConfigValue,
  normalizeSlashText,
  resolveSlashExecution,
  sideCommandName,
  type UploadCall,
};

/* ============================================================================
 * Connection & Client Store Hooks
 * ============================================================================ */

export function useSessionConnection(computerKey: string): Connection | undefined {
  const activeConnection = useStore(engine.state, (s) => s.connection);
  const computers = useStore(engine.state, (s) => s.computers);
  const localComputer = useStore(engine.state, (s) => s.localComputer);

  const matchedComputer = useMemo(
    () => engine.computerForKey(computerKey),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [computerKey, computers, localComputer],
  );
  const matchedComputerRef = useRef(matchedComputer);
  matchedComputerRef.current = matchedComputer;
  const lastSyncedRouteKeyRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!computerKey) {
      lastSyncedRouteKeyRef.current = undefined;
      return;
    }
    if (lastSyncedRouteKeyRef.current === computerKey) return;
    const target = matchedComputerRef.current;
    if (!target) return;
    lastSyncedRouteKeyRef.current = computerKey;
    if (engine.state.getState().connection?.computer.key === target.key) return;
    try {
      engine.select(target);
    } catch {
      // Engine may not be booted in isolated component unit tests where `engine.state` holds a mock connection.
    }
  }, [computerKey, matchedComputer?.key]);

  if (activeConnection?.computer.key === computerKey) {
    return activeConnection;
  }
  if (
    activeConnection &&
    matchedComputer &&
    activeConnection.computer.key === matchedComputer.key
  ) {
    return activeConnection;
  }
  return activeConnection && !computerKey ? activeConnection : undefined;
}

const FALLBACK_STORE = createStore<Record<string, never>>(() => ({}));

export function useClientSelector<T>(
  connection: Connection | undefined,
  selector: (state: ClientState & ClientActions) => T,
  fallback: T,
): T {
  const store = connection?.store ?? FALLBACK_STORE;
  return useStore(store as never, (state) =>
    connection ? selector(state as ClientState & ClientActions) : fallback,
  );
}

/* ============================================================================
 * Shared Session UI Store (Syncs Shell Titlebar Actions <-> Session Workspace)
 * ============================================================================ */

export interface SessionUiEntry {
  transcriptMode?: import("@linkshell/client-core").TranscriptMode;
  searchOpen: boolean;
  searchQuery: string;
  activeSearchItemId?: string;
  activeSearchOccurrence: number;
  activeSearchIndex: number;
  scrollToItemId?: string;
  scrollNonce: number;
  /** Bumped when the person sends: the timeline goes back to its newest message, as the old client did on `sentId`. */
  followNonce: number;
}

interface SessionUiState {
  byKey: Record<string, SessionUiEntry>;
  setTranscriptMode(key: string, mode: import("@linkshell/client-core").TranscriptMode): void;
  setSearchOpen(key: string, open: boolean): void;
  toggleSearch(key: string): void;
  setSearchQuery(key: string, query: string): void;
  setActiveSearchMatch(
    key: string,
    match: { itemId: string; occurrenceInItem: number; globalIndex: number } | undefined,
  ): void;
  requestScrollToItem(key: string, itemId: string): void;
  requestFollow(key: string): void;
}

const DEFAULT_UI_ENTRY: SessionUiEntry = {
  searchOpen: false,
  searchQuery: "",
  activeSearchOccurrence: 0,
  activeSearchIndex: 0,
  scrollNonce: 0,
  followNonce: 0,
};

export function sessionKeyOf(computerKey: string, sessionId: string): string {
  return `${computerKey}\n${sessionId}`;
}

export const sessionUiStore = createStore<SessionUiState>((set) => ({
  byKey: {},
  setTranscriptMode: (key, transcriptMode) => set(({ byKey }) => ({
    byKey: { ...byKey, [key]: { ...(byKey[key] ?? DEFAULT_UI_ENTRY), transcriptMode } },
  })),
  setSearchOpen: (key, open) =>
    set((state) => {
      const current = state.byKey[key] ?? DEFAULT_UI_ENTRY;
      return {
        byKey: {
          ...state.byKey,
          [key]: {
            ...current,
            searchOpen: open,
            searchQuery: open ? current.searchQuery : "",
            activeSearchItemId: open ? current.activeSearchItemId : undefined,
            activeSearchOccurrence: open ? current.activeSearchOccurrence : 0,
            activeSearchIndex: open ? current.activeSearchIndex : 0,
          },
        },
      };
    }),
  toggleSearch: (key) =>
    set((state) => {
      const current = state.byKey[key] ?? DEFAULT_UI_ENTRY;
      const nextOpen = !current.searchOpen;
      return {
        byKey: {
          ...state.byKey,
          [key]: {
            ...current,
            searchOpen: nextOpen,
            searchQuery: nextOpen ? current.searchQuery : "",
            activeSearchItemId: nextOpen ? current.activeSearchItemId : undefined,
            activeSearchOccurrence: nextOpen ? current.activeSearchOccurrence : 0,
            activeSearchIndex: nextOpen ? current.activeSearchIndex : 0,
          },
        },
      };
    }),
  setSearchQuery: (key, query) =>
    set((state) => {
      const current = state.byKey[key] ?? DEFAULT_UI_ENTRY;
      const hasQuery = Boolean(query.trim());
      return {
        byKey: {
          ...state.byKey,
          [key]: {
            ...current,
            searchOpen: true,
            searchQuery: query,
            ...(hasQuery
              ? {}
              : {
                  activeSearchItemId: undefined,
                  activeSearchOccurrence: 0,
                  activeSearchIndex: 0,
                }),
          },
        },
      };
    }),
  setActiveSearchMatch: (key, match) =>
    set((state) => {
      const current = state.byKey[key] ?? DEFAULT_UI_ENTRY;
      const nextItemId = match?.itemId;
      const nextOcc = match?.occurrenceInItem ?? 0;
      const nextIdx = match?.globalIndex ?? 0;
      if (
        current.activeSearchItemId === nextItemId &&
        current.activeSearchOccurrence === nextOcc &&
        current.activeSearchIndex === nextIdx
      ) {
        return state;
      }
      return {
        byKey: {
          ...state.byKey,
          [key]: {
            ...current,
            activeSearchItemId: nextItemId,
            activeSearchOccurrence: nextOcc,
            activeSearchIndex: nextIdx,
          },
        },
      };
    }),
  requestScrollToItem: (key, itemId) =>
    set((state) => {
      const current = state.byKey[key] ?? DEFAULT_UI_ENTRY;
      return {
        byKey: {
          ...state.byKey,
          [key]: {
            ...current,
            scrollToItemId: itemId,
            scrollNonce: current.scrollNonce + 1,
          },
        },
      };
    }),
  requestFollow: (key) =>
    set((state) => {
      const current = state.byKey[key] ?? DEFAULT_UI_ENTRY;
      return {
        byKey: {
          ...state.byKey,
          [key]: { ...current, followNonce: (current.followNonce ?? 0) + 1 },
        },
      };
    }),
}));

/** Fire-and-forget actions still owe the person feedback when they fail. */
export function reportOnFailure(promise: Promise<unknown>): void {
  void promise.catch((error: unknown) => reportDesktopError(error));
}

/**
 * Formats an RPC or transport failure via `@linkshell/client-core`'s structured
 * `AppErrorCode` error formatter (never sniffs scripts by regex).
 */
export function describeActionError(
  error: unknown,
  fallback: string,
  locale: Locale = getDesktopLocale(),
): string {
  return formatActionError(error, locale, { fallback });
}

export interface SetTransientActionErrorOptions {
  /** Raw or structured error used to classify disconnect vs timeout failures. */
  source?: unknown;
  /** Explicit classification for local guards (e.g. sending while offline). */
  connectionKind?: ConnectionErrorKind;
  /** Submission ID associated with this error so host confirmation clears it. */
  clientMessageId?: string;
  /** Override baseline timeline `lastSeq` snapshot at the moment of failure. */
  lastSeqAtError?: number;
}

interface TransientActionErrorState {
  message: string;
  disconnect: boolean;
  clearWhenReady: boolean;
  clearOnReconnect: boolean;
  lastSeqAtError: number;
  clientMessageId?: string;
}

/**
 * Holds an inline composer/card action error and automatically clears stale disconnect or
 * timeout banners when the link recovers (or when live session events prove the link is back).
 */
export function useTransientActionError(options: {
  ready: boolean;
  readReadyNow: () => boolean;
  lastSeq?: number;
  resetKey?: string;
}) {
  const { ready, readReadyNow, lastSeq, resetKey } = options;
  const [state, setState] = useState<TransientActionErrorState | undefined>();
  const readReadyNowRef = useRef(readReadyNow);
  readReadyNowRef.current = readReadyNow;
  const lastSeqRef = useRef(lastSeq);
  lastSeqRef.current = lastSeq;
  const prevResetKeyRef = useRef(resetKey);

  useEffect(() => {
    if (prevResetKeyRef.current !== resetKey) {
      prevResetKeyRef.current = resetKey;
      setState(undefined);
    }
  }, [resetKey]);

  useEffect(() => {
    if (!state) return;
    if (ready) {
      if (
        state.clearWhenReady ||
        (state.disconnect && lastSeq !== undefined && lastSeq > state.lastSeqAtError)
      ) {
        setState(undefined);
      }
    } else if (state.clearOnReconnect && !state.clearWhenReady) {
      setState((curr) =>
        curr && curr.clearOnReconnect && !curr.clearWhenReady
          ? { ...curr, clearWhenReady: true }
          : curr,
      );
    }
  }, [lastSeq, ready, state]);

  const setError = useCallback(
    (message: string | undefined, opts?: SetTransientActionErrorOptions) => {
      if (!message) {
        setState(undefined);
        return;
      }
      const kind =
        opts?.connectionKind ??
        (opts?.source !== undefined ? connectionErrorKind(opts.source) : undefined);
      const readyNow = readReadyNowRef.current();
      setState({
        message,
        disconnect: kind === "disconnect",
        clearWhenReady: kind !== undefined && !readyNow,
        clearOnReconnect: kind !== undefined,
        lastSeqAtError: opts?.lastSeqAtError ?? lastSeqRef.current ?? 0,
        clientMessageId: opts?.clientMessageId,
      });
    },
    [],
  );

  const clearError = useCallback(() => {
    setState(undefined);
  }, []);

  const clearForSubmission = useCallback((clientMessageId: string) => {
    setState((curr) =>
      curr && (curr.clientMessageId === clientMessageId || curr.clearOnReconnect || curr.clearWhenReady)
        ? undefined
        : curr,
    );
  }, []);

  return {
    error: state?.message,
    setError,
    clearError,
    clearForSubmission,
  };
}

/** Returns the latest host-confirmed timeline item id (ignoring optimistic/failed local bubbles). */
export function lastConfirmedItemId(view: SessionView | undefined): string | undefined {
  if (!view?.items?.length) return undefined;
  for (let i = view.items.length - 1; i >= 0; i -= 1) {
    const item = view.items[i]!;
    if (item.kind === "user" && (item.pending || item.failed)) continue;
    return item.id;
  }
  return undefined;
}

/** Synchronous fingerprint for a text + pasted-block draft (no local file attachments). */
export function computeDraftTextFingerprint(
  text: string,
  pastedBlocks: readonly PastedTextBlock[],
): string | undefined {
  const blocks: ContentBlock[] = [];
  const trimmed = text.trim();
  if (trimmed) blocks.push({ type: "text", text: trimmed });
  for (const pasted of pastedBlocks) {
    if (pasted.text.trim()) blocks.push({ type: "text", text: pasted.text });
  }
  return blocks.length > 0 ? computeSubmissionFingerprint(blocks) : undefined;
}

/**
 * True once the host has authoritatively accepted a submission — either by echoing
 * `local-<clientMessageId>` in the timeline, listing `clientMessageId` in `session.queue`,
 * or (for older drivers that omit `clientId`) echoing an identical user message after the
 * submission's baseline timeline seq.
 */
export function isSubmissionConfirmedByHost(
  view: SessionView | undefined,
  queue: readonly QueueEntry[] | undefined,
  clientMessageId: string,
  fallback?: {
    fingerprint: string;
    baselineLastSeq: number;
    baselineTailItemId?: string;
  },
): boolean {
  const items = view?.items;
  if (view && items) {
    const localId = `local-${clientMessageId}`;
    const idx = view.index?.[localId];
    const item =
      idx !== undefined ? items[idx] : items.find((entry) => entry.id === localId);
    if (item?.kind === "user" && !item.pending && !item.failed) {
      return true;
    }
  }
  if (queue?.some((entry) => entry.clientMessageId === clientMessageId && !entry.pending)) {
    return true;
  }
  if (fallback && view && items && (view.lastSeq ?? 0) > fallback.baselineLastSeq) {
    let startIdx: number | undefined;
    if (fallback.baselineTailItemId !== undefined) {
      const indexed = view.index?.[fallback.baselineTailItemId];
      const tailIdx =
        indexed !== undefined
          ? indexed
          : items.findIndex((entry) => entry.id === fallback.baselineTailItemId);
      if (tailIdx >= 0) {
        startIdx = tailIdx + 1;
      } else if ((view.startSeq ?? 0) >= fallback.baselineLastSeq) {
        startIdx = 0;
      }
    } else {
      startIdx = 0;
    }
    if (startIdx !== undefined) {
      for (let i = startIdx; i < items.length; i += 1) {
        const item = items[i]!;
        if (
          item.kind === "user" &&
          !item.pending &&
          !item.failed &&
          computeSubmissionFingerprint(item.blocks) === fallback.fingerprint
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export function useSessionUi(computerKey: string, sessionId: string): SessionUiEntry {
  const key = sessionKeyOf(computerKey, sessionId);
  return useStore(sessionUiStore, (state) => state.byKey[key] ?? DEFAULT_UI_ENTRY);
}

/* ============================================================================
 * Inspector File Navigation Bridge
 * ============================================================================ */

export const INSPECTOR_OPEN_FILE_EVENT = "linkshell-inspector-open-file";

let dispatchingOpenFileHelper = false;

/** True while `openFileInInspector` is synchronously broadcasting its event after already opening the tab. */
export function isDispatchingOpenFileInInspector(): boolean {
  return dispatchingOpenFileHelper;
}

export function openFileInInspector(
  computerKey: string,
  sessionId: string | undefined,
  path: string,
  line?: number,
  endLine?: number,
): void {
  const spec =
    typeof line === "number" && line > 0
      ? typeof endLine === "number" && endLine > line
        ? `${path}#L${line}-L${endLine}`
        : `${path}#L${line}`
      : path;
  openFileTabInInspector(computerKey, sessionId, spec, { openPanel: true });
  if (typeof window !== "undefined") {
    dispatchingOpenFileHelper = true;
    try {
      window.dispatchEvent(
        new CustomEvent(INSPECTOR_OPEN_FILE_EVENT, {
          detail: { computerKey, sessionId, path, line, endLine },
        }),
      );
    } finally {
      dispatchingOpenFileHelper = false;
    }
  }
}

/* ============================================================================
 * Localized Session Copy (`zh` / `en` / `ja`)
 * ============================================================================ */

export interface SessionCopy {
  // New Session
  newSessionHeading: string;
  newSessionSubheading: string;
  taskLabel: string;
  startSessionLabel: string;
  selectModelLabel: string;
  selectDirectory: string;
  browseDirectory: string;
  recentProjects: string;
  noAgentsInstalled: string;
  agentUnavailable: string;
  worktreeChipLabel: string;
  worktreeHintClean: string;
  worktreeHintDirty: string;
  loadingModels: string;
  fetchingModels: string;
  defaultModel: string;
  refreshModels: string;
  modelsNotRunningAction: string;
  cachedModelsChip: string;
  modelsOfflineLaunchHint: string;
  modelsCachedRefreshHint: string;
  startingSession: string;
  directoryPlaceholder: string;
  newFolder: string;
  folderNamePrompt: string;
  useThisDirectory: string;
  parentDirectory: string;
  searchDirectories: string;
  emptyDirectory: string;

  // Composer
  composerPlaceholder: string;
  composerBusyPlaceholder: string;
  composerBusyModEnterPlaceholder: (shortcut: string) => string;
  composerInterruptPlaceholder: string;
  interruptSendLabel: string;
  selectionActions: string;
  selectionAskSide: string;
  selectionQuote: string;
  quotedSelectionToast: string;
  quotedContentLabel: string;
  removeQuote: string;
  removeSlashCommand: (name: string) => string;
  insertQuoteAsText: string;
  quotedLinesCount: (lines: number) => string;
  workspaceFolderLabel: string;
  cmdNew: string;
  cmdStop: string;
  cmdModel: string;
  cmdModelHint: string;
  cmdMode: string;
  cmdModeHint: string;
  cmdStatus: string;
  cmdSide: string;
  cmdSideHint: string;
  cmdClaudeCompact: string;
  cmdClaudeCompactHint: string;
  cmdClaudeInit: string;
  cmdReview: string;
  cmdPrComments: string;
  cmdCodexCompact: string;
  cmdCodexReview: string;
  cmdClearDraft: string;
  codexLockedRunningBanner: string;
  codexLockedIdleBanner: string;
  codexDesktopQueueRunningHint: string;
  codexDesktopQueueIdleHint: string;
  forkAndContinue: string;
  recheckUnlock: string;
  uploadingPromptLabel: string;
  desktopDrivenBanner: string;
  dropFilesHint: string;
  canvasDropFilesTitle: string;
  canvasDropFilesSubtitle: string;
  commandsHeading: string;
  filesHeading: string;
  noMatchingFiles: string;
  retryFailed: string;
  discardFailed: string;
  cycleModeHint: string;
  clearReviews: string;

  // Timeline & Cards
  loadEarlier: string;
  loadingEarlier: string;
  beginningOfSession: string;
  emptyTimeline: string;
  /** One-line stand-in for a single timeline entry that failed to render. */
  entryRenderFailed: string;
  youLabel: string;
  thoughtLabel: string;
  planLabel: string;
  wrapUpLabel: string;
  forkFromHere: string;
  copyMessage: string;
  quoteMessage: string;
  reuseMessage: string;
  pendingDelivery: string;
  acceptedDelivery: string;
  failedDelivery: string;
  expandSteps: (count: number) => string;
  collapseSteps: string;
  viewFullParams: string;
  toolParamsAria: string;
  openConsentUrl: string;
  urlConsentWarning: (url: string) => string;
  submitAnswers: string;
  otherOption: string;
  otherPlaceholder: string;
  answerPlaceholder: string;
  asyncQuestionBadge: string;
  replyAction: string;
  subagentRunning: string;
  subagentDone: string;
  subagentStopped: string;
  subagentPaused: string;
  subagentUnknown: string;
  subagentWorking: string;
  subagentFinished: string;
  subagentFailedShort: string;
  subagentStepsCount: (count: number) => string;
  subagentWritingReply: string;
  subagentThinking: string;
  subagentGroupTitle: (total: number, running: number, failed: number) => string;
  subagentGroupShowMore: (hidden: number) => string;
  subagentGroupCollapse: string;
  workflowProgress: (completed: number, started: number) => string;
  workflowStarting: string;
  showFullOutput: (hiddenLines: number, totalLines: number) => string;
  collapseOutput: string;
  newChapter: string;
  yesterdayLabel: string;

  // Header & Outline
  turnOutlineLabel: string;
  findInSession: string;
  exportMarkdown: string;
  closeFind: string;
  matchesCount: (count: number) => string;
  openInEditor: string;
  openInCursor: string;
  openInVsCode: string;
  openInZed: string;
  openInTerminal: string;
  moreSessionActions: string;
  sessionNotFound: string;
  connectingComputer: string;

  // Diff review
  diffViewMode: string;
  reviewPlaceholder: string;
  saveComment: string;
  cancelAction: string;
  deleteComment: string;
  showFullDiff: (remainingLines: number) => string;

  // Floating Context Status Pills
  tasksPillLabel: (done: number, total: number) => string;
  subagentsPillLabel: (count: number, running: number) => string;
  viewChangesLabel: string;
  viewErrorDetails: string;
  hideErrorDetails: string;
  retryTurnAction: string;
  switchModelAction: string;
  copyBranch: string;
  branchCopied: string;
  pathCopiedToast: string;
  titleCopiedToast: string;
  idCopiedToast: string;
  exportedMarkdownToast: string;

  // Delivery, loading and recovery states
  loadingHistory: string;
  turnElapsed: string;
  sendingPrompt: string;
  startingTurn: string;
  sendFailedKept: string;
  offlineSendBlocked: string;
  firstMessageNotSent: (detail: string) => string;
  actionFailed: string;
  wrapUpAppHint: string;
  wrapUpSendFailed: string;
  imageLabel: string;
  attachedImage: string;
  dismissNotice: string;
  sessionCardStates: Record<"starting" | "started" | "proposed" | "failed", string>;
  openSessionTitle: (title: string) => string;
  findPrevious: string;
  findNext: string;
  noMatches: string;
  matchPosition: (index: number, total: number) => string;
  retryModels: string;
  loadingDirectory: string;
  directoryLoadFailed: string;
  reconnectNow: string;
  connectionReconnecting: string;
  connectionOffline: string;
  connectionLocked: string;
  turnCancelled: string;
  turnMaxTokens: string;
  turnRefusal: string;
  turnMaxRequests: string;
  permissionClosedUnknown: string;
  permissionCancelled: string;
  permissionExpired: string;
  permissionResolvedElsewhere: string;
  permissionHostRestarted: string;
  contextUsageNone: string;
  availableCommandsLabel: string;
  configSummaryEmpty: string;
}

const COPY_BY_LOCALE: Record<Locale, SessionCopy> = {
  zh: {
    newSessionHeading: "新建会话",
    newSessionSubheading: "选好智能体和工作目录，写下任务就开始；留空则直接进入会话。",
    taskLabel: "任务描述",
    startSessionLabel: "开始会话",
    selectModelLabel: "选择模型",
    selectDirectory: "选择工作目录",
    browseDirectory: "浏览目录",
    recentProjects: "最近项目",
    noAgentsInstalled: "当前电脑尚未检测到可用的编码智能体（Claude Code / Codex / ACP）。",
    agentUnavailable: "未安装或未登录",
    worktreeChipLabel: "Worktree",
    worktreeHintClean: "将在独立 Git Worktree 分支中隔离运行，不改动当前工作区。",
    worktreeHintDirty: "注意：新 Worktree 从最近一次提交检出，不包含当前未提交修改。",
    loadingModels: "加载模型",
    fetchingModels: "获取模型中",
    defaultModel: "默认模型",
    refreshModels: "刷新模型列表",
    modelsNotRunningAction: "未运行 · 获取模型",
    cachedModelsChip: "缓存",
    modelsOfflineLaunchHint: "桌面端未运行，点击启动并拉取最新模型与额度",
    modelsCachedRefreshHint: "当前显示缓存的模型与额度，点击重新拉取",
    startingSession: "正在启动",
    directoryPlaceholder: "输入或选择项目路径",
    newFolder: "新建文件夹",
    folderNamePrompt: "新文件夹名称",
    useThisDirectory: "使用此目录",
    parentDirectory: "上一级",
    searchDirectories: "筛选子目录",
    emptyDirectory: "此目录下没有子文件夹",

    composerPlaceholder: "输入任务、@引用文件、粘贴图片，或输入 / 执行命令",
    composerBusyPlaceholder: "补充说明，回车排队发送",
    composerBusyModEnterPlaceholder: (shortcut) => `补充说明，${shortcut} 排队发送`,
    composerInterruptPlaceholder: "补充说明，回车排队发送",
    interruptSendLabel: "中断并发送",
    selectionActions: "所选文字",
    selectionAskSide: "在侧边问答中提问",
    selectionQuote: "引用到回复",
    quotedSelectionToast: "已引用到输入框",
    quotedContentLabel: "引用内容",
    removeQuote: "移除引用",
    removeSlashCommand: (name) => `移除 /${name}`,
    insertQuoteAsText: "展开到输入框",
    quotedLinesCount: (lines) => `${lines} 行`,
    workspaceFolderLabel: "工作目录",
    cmdNew: "在同一项目目录开启新会话",
    cmdStop: "停止当前正在运行的回合",
    cmdModel: "查看或切换模型",
    cmdModelHint: "[模型名]",
    cmdMode: "查看或切换权限模式",
    cmdModeHint: "[模式]",
    cmdStatus: "查看会话目录、模型与上下文状态",
    cmdSide: "侧边问答：问一个问题，不打断这一轮，也不进入会话",
    cmdSideHint: "问题",
    cmdClaudeCompact: "压缩上下文历史以释放窗口空间",
    cmdClaudeCompactHint: "[保留重点]",
    cmdClaudeInit: "分析代码库并生成 CLAUDE.md",
    cmdReview: "审查当前代码改动",
    cmdPrComments: "读取并处理当前 PR 评论",
    cmdCodexCompact: "压缩当前对话上下文",
    cmdCodexReview: "对当前分支或未提交改动执行代码审查",
    cmdClearDraft: "清空当前已输入的草稿",
    codexLockedRunningBanner: "发送未通过：当前回合正在电脑的 ChatGPT / Codex 桌面端运行，草稿已保留。请在那边停止并关闭/退出后点「重新检测」，或点「分叉并继续」带入草稿继续。",
    codexLockedIdleBanner: "发送未通过：此会话仍被电脑的 ChatGPT / Codex 桌面端占用写锁（回合结束后桌面端后台仍可能缓存在内存），草稿已保留。关闭或退出那边后可点「重新检测」，或点「分叉并继续」带入草稿继续。",
    codexDesktopQueueRunningHint: "已排入桌面端队列 · 本轮结束后自动开始",
    codexDesktopQueueIdleHint: "已交给桌面端队列 · 约 10 秒内自动开始",
    forkAndContinue: "分叉并继续",
    recheckUnlock: "重新检测",
    uploadingPromptLabel: "正在上传并发送",
    desktopDrivenBanner: "此会话当前在电脑终端中操作，接管后即可在此继续对话。",
    dropFilesHint: "松开以添加附件",
    canvasDropFilesTitle: "释放以附加到对话",
    canvasDropFilesSubtitle: "支持图片与文件",
    commandsHeading: "斜杠命令",
    filesHeading: "引用项目文件",
    noMatchingFiles: "未找到匹配文件",
    retryFailed: "重试发送",
    discardFailed: "放弃",
    cycleModeHint: "Shift+Tab 切换模式",
    clearReviews: "清空批注",

    loadEarlier: "加载更早记录",
    loadingEarlier: "正在加载历史记录",
    beginningOfSession: "已显示会话起点",
    emptyTimeline: "会话已就绪，在下方输入框发送第一条指令。",
    entryRenderFailed: "这条内容无法显示",
    youLabel: "你",
    thoughtLabel: "思考过程",
    planLabel: "执行计划",
    wrapUpLabel: "阶段总结",
    forkFromHere: "从此处分叉会话",
    copyMessage: "复制内容",
    quoteMessage: "引用到回复",
    reuseMessage: "重新编辑",
    pendingDelivery: "发送中",
    acceptedDelivery: "已送达",
    failedDelivery: "发送失败",
    expandSteps: (count) => `展开 ${count} 步详情`,
    collapseSteps: "收起步骤",
    viewFullParams: "查看完整参数",
    toolParamsAria: "待批准的工具参数",
    openConsentUrl: "在浏览器中打开授权链接",
    urlConsentWarning: (url) => `即将使用系统默认浏览器打开外部链接：\n${url}`,
    submitAnswers: "提交回答",
    otherOption: "其他（自定义输入）",
    otherPlaceholder: "填写自定义内容",
    answerPlaceholder: "输入你的回答",
    asyncQuestionBadge: "可稍后回答",
    replyAction: "发送回答",
    subagentRunning: "子智能体运行中",
    subagentDone: "子智能体已完成",
    subagentStopped: "已停止",
    subagentPaused: "已暂停",
    subagentUnknown: "结果待确认",
    subagentWorking: "运行中",
    subagentFinished: "已完成",
    subagentFailedShort: "失败",
    subagentStepsCount: (count) => `${count} 步`,
    subagentWritingReply: "正在写回复…",
    subagentThinking: "思考中…",
    subagentGroupTitle: (total, running, failed) => {
      const parts = [`${total} 个子智能体`];
      if (running > 0) parts.push(`${running} 运行中`);
      if (failed > 0) parts.push(`${failed} 失败`);
      return parts.join(" · ");
    },
    subagentGroupShowMore: (hidden) => `展开其余 ${hidden} 个子智能体`,
    subagentGroupCollapse: "收起列表",
    workflowProgress: (completed, started) => `已完成 ${completed} / 已启动 ${started} 个 Agent`,
    workflowStarting: "正在启动…",
    showFullOutput: (hiddenLines, totalLines) => `展开全部输出（省略了前 ${hiddenLines} 行，共 ${totalLines} 行）`,
    collapseOutput: "仅显示末尾",
    newChapter: "新章节",
    yesterdayLabel: "昨天",

    turnOutlineLabel: "对话大纲与跳转",
    findInSession: "会话内查找",
    exportMarkdown: "导出为 Markdown",
    closeFind: "关闭查找",
    matchesCount: (count) => `${count} 处匹配`,
    openInEditor: "打开项目",
    openInCursor: "在 Cursor 中打开",
    openInVsCode: "在 VS Code 中打开",
    openInZed: "在 Zed 中打开",
    openInTerminal: "在系统终端中打开",
    moreSessionActions: "更多会话操作",
    sessionNotFound: "正在同步会话状态",
    connectingComputer: "正在连接电脑",

    diffViewMode: "差异视图模式",
    reviewPlaceholder: "输入对这几行代码的修改意见",
    saveComment: "添加批注",
    cancelAction: "取消",
    deleteComment: "删除",
    showFullDiff: (remainingLines) => `展开剩余 ${remainingLines} 行差异`,

    tasksPillLabel: (done, total) => `${done}/${total} 任务`,
    subagentsPillLabel: (count, running) =>
      running > 0 ? `${count} 个子智能体 · ${running} 个运行中` : `${count} 个子智能体`,
    viewChangesLabel: "查看代码变更",
    viewErrorDetails: "查看详情",
    hideErrorDetails: "收起详情",
    retryTurnAction: "重试",
    switchModelAction: "切换模型",
    copyBranch: "复制分支名",
    branchCopied: "已复制分支名",
    pathCopiedToast: "已复制工作目录路径",
    titleCopiedToast: "已复制会话标题",
    idCopiedToast: "已复制会话 ID",
    exportedMarkdownToast: "已导出 Markdown",
    loadingHistory: "正在加载会话记录",
    turnElapsed: "本轮已进行",
    sendingPrompt: "正在发送",
    startingTurn: "正在启动智能体",
    sendFailedKept: "发送失败，输入和附件已保留，可修改后重新发送",
    offlineSendBlocked: "会话连接正在恢复，输入和附件已保留，请同步完成后重试",
    firstMessageNotSent: (detail) => `会话已创建，但第一条消息没有发出：${detail}。内容已放回该会话的输入框。`,
    actionFailed: "操作没有送达电脑，请重试",
    wrapUpAppHint: "在 Claude App 里操作",
    wrapUpSendFailed: "消息发送失败，请重试",
    imageLabel: "图片",
    attachedImage: "附加的图片",
    dismissNotice: "关闭提示",
    sessionCardStates: { starting: "正在启动", started: "已启动", proposed: "已提议，等你开始", failed: "启动失败" },
    openSessionTitle: (title) => `打开「${title}」`,
    findPrevious: "上一个匹配",
    findNext: "下一个匹配",
    noMatches: "无匹配",
    matchPosition: (index, total) => `${index} / ${total}`,
    retryModels: "重新加载模型",
    loadingDirectory: "正在读取目录",
    directoryLoadFailed: "无法读取此目录",
    reconnectNow: "立即重连",
    connectionReconnecting: "正在恢复连接",
    connectionOffline: "连接已断开",
    connectionLocked: "需要输入访问密码",
    turnCancelled: "已停止",
    turnMaxTokens: "达到输出上限，回复被截断",
    turnRefusal: "Agent 拒绝了这个请求",
    turnMaxRequests: "达到单轮请求上限",
    permissionClosedUnknown: "已关闭（结果未知）",
    permissionCancelled: "已取消",
    permissionExpired: "已过期",
    permissionResolvedElsewhere: "已在其他位置处理",
    permissionHostRestarted: "服务重启（结果未知）",
    contextUsageNone: "当前会话暂无上下文用量数据",
    availableCommandsLabel: "可用命令",
    configSummaryEmpty: "当前会话没有可调整的配置项",
  },
  en: {
    newSessionHeading: "New session",
    newSessionSubheading: "Pick an agent and a folder, then describe the task — or leave it empty to open the session.",
    taskLabel: "任务描述",
    startSessionLabel: "开始会话",
    selectModelLabel: "选择模型",
    selectDirectory: "Select Working Directory",
    browseDirectory: "Browse",
    recentProjects: "Recent Projects",
    noAgentsInstalled: "No coding agents detected on this computer yet (Claude Code / Codex / ACP).",
    agentUnavailable: "Unavailable",
    worktreeChipLabel: "Worktree",
    worktreeHintClean: "Runs in an isolated Git worktree branch without touching your working tree.",
    worktreeHintDirty: "Note: New worktrees check out HEAD and omit uncommitted local changes.",
    loadingModels: "Loading models",
    fetchingModels: "Fetching models",
    defaultModel: "Default Model",
    refreshModels: "Refresh models",
    modelsNotRunningAction: "Not running · Fetch",
    cachedModelsChip: "Cached",
    modelsOfflineLaunchHint: "Desktop app is not running. Click to launch and fetch live models & usage.",
    modelsCachedRefreshHint: "Showing cached models & usage. Click to refresh.",
    startingSession: "Starting",
    directoryPlaceholder: "Enter or browse directory path",
    newFolder: "New Folder",
    folderNamePrompt: "Folder name",
    useThisDirectory: "Select Directory",
    parentDirectory: "Up",
    searchDirectories: "Filter folders",
    emptyDirectory: "No subdirectories here",

    composerPlaceholder: "Ask anything, @mention files, paste images, or type / for commands",
    composerBusyPlaceholder: "Add a follow-up — Enter to queue",
    composerBusyModEnterPlaceholder: (shortcut) => `Add a follow-up — ${shortcut} to queue`,
    composerInterruptPlaceholder: "Add a follow-up — Enter to queue",
    interruptSendLabel: "Interrupt & Send",
    selectionActions: "Selected text",
    selectionAskSide: "Ask in Side Chat",
    selectionQuote: "Quote in Reply",
    quotedSelectionToast: "Quoted to composer",
    quotedContentLabel: "Quoted",
    removeQuote: "Remove quote",
    removeSlashCommand: (name) => `Remove /${name}`,
    insertQuoteAsText: "Insert into input",
    quotedLinesCount: (lines) => (lines === 1 ? "1 line" : `${lines} lines`),
    workspaceFolderLabel: "Workspace folder",
    cmdNew: "Start a new session in the same project",
    cmdStop: "Stop the running turn",
    cmdModel: "Show or switch the model",
    cmdModelHint: "[model]",
    cmdMode: "Show or switch the permission mode",
    cmdModeHint: "[mode]",
    cmdStatus: "Show the session's folder, model and context use",
    cmdSide: "Side question: ask without interrupting this turn or adding to the session",
    cmdSideHint: "question",
    cmdClaudeCompact: "Compact the conversation history to free up context",
    cmdClaudeCompactHint: "[what to keep]",
    cmdClaudeInit: "Analyze the codebase and write CLAUDE.md",
    cmdReview: "Review the current changes",
    cmdPrComments: "Read and address the current PR's comments",
    cmdCodexCompact: "Compact the current conversation",
    cmdCodexReview: "Review the current branch or uncommitted changes",
    cmdClearDraft: "Clear what you've typed",
    codexLockedRunningBanner: "Send blocked: this turn is running in the ChatGPT / Codex desktop app (draft kept). Stop and close/quit it there then click Recheck, or click Fork & Continue to carry your draft into LinkShell.",
    codexLockedIdleBanner: "Send blocked: this session is still writer-locked by the ChatGPT / Codex desktop app (it may keep threads cached in memory while open; draft kept). Close or quit it there and click Recheck, or click Fork & Continue to carry your draft into LinkShell.",
    codexDesktopQueueRunningHint: "Queued in desktop app · starts after current turn",
    codexDesktopQueueIdleHint: "Sent to desktop queue · starts within ~10s",
    forkAndContinue: "Fork & Continue",
    recheckUnlock: "Recheck",
    uploadingPromptLabel: "Uploading & sending",
    desktopDrivenBanner: "This session is currently controlled in the local terminal. Take over to reply here.",
    dropFilesHint: "Drop files to attach",
    canvasDropFilesTitle: "Drop files to attach",
    canvasDropFilesSubtitle: "Images and files",
    commandsHeading: "Slash Commands",
    filesHeading: "Project Files",
    noMatchingFiles: "No matching files",
    retryFailed: "Retry",
    discardFailed: "Discard",
    cycleModeHint: "Shift+Tab cycles mode",
    clearReviews: "Clear",

    loadEarlier: "Load earlier history",
    loadingEarlier: "Loading earlier history",
    beginningOfSession: "Beginning of session",
    emptyTimeline: "Session ready. Send a message below to get started.",
    entryRenderFailed: "This item can't be shown",
    youLabel: "You",
    thoughtLabel: "Reasoning",
    planLabel: "Execution Plan",
    wrapUpLabel: "Summary",
    forkFromHere: "Fork from this turn",
    copyMessage: "Copy message",
    quoteMessage: "Quote in reply",
    reuseMessage: "Reuse in composer",
    pendingDelivery: "Sending",
    acceptedDelivery: "Delivered",
    failedDelivery: "Delivery failed",
    expandSteps: (count) => `Show ${count} steps`,
    collapseSteps: "Collapse steps",
    viewFullParams: "Inspect full parameters",
    toolParamsAria: "Pending tool parameters",
    openConsentUrl: "Open authorization link",
    urlConsentWarning: (url) => `Open external URL in your default browser?\n${url}`,
    submitAnswers: "Submit Answers",
    otherOption: "Other (custom)",
    otherPlaceholder: "Specify your answer",
    answerPlaceholder: "Type your answer",
    asyncQuestionBadge: "Answer anytime",
    replyAction: "Send Reply",
    subagentRunning: "Subagent running",
    subagentDone: "Subagent completed",
    subagentStopped: "Stopped",
    subagentPaused: "Paused",
    subagentUnknown: "Outcome unknown",
    subagentWorking: "Running",
    subagentFinished: "Done",
    subagentFailedShort: "Failed",
    subagentStepsCount: (count) => (count === 1 ? "1 step" : `${count} steps`),
    subagentWritingReply: "Writing reply…",
    subagentThinking: "Thinking…",
    subagentGroupTitle: (total, running, failed) => {
      const parts = [`${total} subagents`];
      if (running > 0) parts.push(`${running} running`);
      if (failed > 0) parts.push(`${failed} failed`);
      return parts.join(" · ");
    },
    subagentGroupShowMore: (hidden) => `Show ${hidden} more subagents`,
    subagentGroupCollapse: "Show fewer",
    workflowProgress: (completed, started) => `${completed} completed / ${started} started`,
    workflowStarting: "Starting…",
    showFullOutput: (hiddenLines, totalLines) => `Show full output (${hiddenLines} earlier lines hidden, ${totalLines} total)`,
    collapseOutput: "Show tail only",
    newChapter: "New chapter",
    yesterdayLabel: "Yesterday",

    turnOutlineLabel: "Turn Outline",
    findInSession: "Find in session",
    exportMarkdown: "Export as Markdown",
    closeFind: "Close find",
    matchesCount: (count) => `${count} matches`,
    openInEditor: "Open In",
    openInCursor: "Open in Cursor",
    openInVsCode: "Open in VS Code",
    openInZed: "Open in Zed",
    openInTerminal: "Open in System Terminal",
    moreSessionActions: "Session actions",
    sessionNotFound: "Syncing session",
    connectingComputer: "Connecting to computer",

    diffViewMode: "Diff view mode",
    reviewPlaceholder: "Write review feedback for this line",
    saveComment: "Add Comment",
    cancelAction: "Cancel",
    deleteComment: "Remove",
    showFullDiff: (remainingLines) => `Show remaining ${remainingLines} diff lines`,

    tasksPillLabel: (done, total) => `${done}/${total} tasks`,
    subagentsPillLabel: (count, running) =>
      running > 0 ? `${count} subagents · ${running} working` : `${count} subagents`,
    viewChangesLabel: "View code changes",
    viewErrorDetails: "Show details",
    hideErrorDetails: "Hide details",
    retryTurnAction: "Retry",
    switchModelAction: "Switch model",
    copyBranch: "Copy branch name",
    branchCopied: "Branch copied",
    pathCopiedToast: "Working directory copied",
    titleCopiedToast: "Session title copied",
    idCopiedToast: "Session ID copied",
    exportedMarkdownToast: "Exported Markdown",
    loadingHistory: "Loading conversation",
    turnElapsed: "This turn",
    sendingPrompt: "Sending",
    startingTurn: "Starting the agent",
    sendFailedKept: "Couldn't send. Your text and attachments are kept; edit and send again.",
    offlineSendBlocked: "Reconnecting to the session. Your text and attachments are kept; send again once it syncs.",
    firstMessageNotSent: (detail) => `The session was created but its first message wasn't sent: ${detail}. The text is back in that session's composer.`,
    actionFailed: "The computer didn't receive this. Try again.",
    wrapUpAppHint: "Done in the Claude app",
    wrapUpSendFailed: "Couldn't send the message. Try again.",
    imageLabel: "Image",
    attachedImage: "Attached image",
    dismissNotice: "Dismiss",
    sessionCardStates: { starting: "Starting", started: "Started", proposed: "Proposed, waiting for you", failed: "Failed to start" },
    openSessionTitle: (title) => `Open "${title}"`,
    findPrevious: "Previous match",
    findNext: "Next match",
    noMatches: "No matches",
    matchPosition: (index, total) => `${index} / ${total}`,
    retryModels: "Reload models",
    loadingDirectory: "Reading folder",
    directoryLoadFailed: "Couldn't read this folder",
    reconnectNow: "Reconnect",
    connectionReconnecting: "Reconnecting",
    connectionOffline: "Disconnected",
    connectionLocked: "Access password required",
    turnCancelled: "Stopped",
    turnMaxTokens: "Output limit reached; reply truncated",
    turnRefusal: "The agent declined this request",
    turnMaxRequests: "Reached per-turn request limit",
    permissionClosedUnknown: "Closed (outcome unknown)",
    permissionCancelled: "Cancelled",
    permissionExpired: "Expired",
    permissionResolvedElsewhere: "Resolved elsewhere",
    permissionHostRestarted: "Host restarted (outcome unknown)",
    contextUsageNone: "No context window usage reported yet",
    availableCommandsLabel: "Available commands",
    configSummaryEmpty: "No configurable options for this session",
  },
  ja: {
    newSessionHeading: "新しいセッション",
    newSessionSubheading: "エージェントと作業フォルダを選び、タスクを書いて開始します。空のままでもセッションを開けます。",
    taskLabel: "任务描述",
    startSessionLabel: "开始会话",
    selectModelLabel: "选择模型",
    selectDirectory: "作業ディレクトリを選択",
    browseDirectory: "フォルダを参照",
    recentProjects: "最近のプロジェクト",
    noAgentsInstalled: "利用可能なエージェント（Claude Code / Codex / ACP）が見つかりません。",
    agentUnavailable: "未インストール",
    worktreeChipLabel: "Worktree",
    worktreeHintClean: "独立した Git Worktree ブランチで実行し、現在の作業ツリーを汚しません。",
    worktreeHintDirty: "注意：新しい Worktree は最新コミットから作成され、未コミットの変更は含まれません。",
    loadingModels: "モデル読込中",
    fetchingModels: "モデル取得中",
    defaultModel: "デフォルトモデル",
    refreshModels: "モデルを再取得",
    modelsNotRunningAction: "未起動 · モデル取得",
    cachedModelsChip: "キャッシュ",
    modelsOfflineLaunchHint: "デスクトップアプリが未起動です。クリックして起動し最新のモデルと使用量を取得",
    modelsCachedRefreshHint: "キャッシュ済みのモデルと使用量を表示中。クリックして再取得",
    startingSession: "起動中",
    directoryPlaceholder: "パスを入力または選択",
    newFolder: "新規フォルダ",
    folderNamePrompt: "新しいフォルダ名",
    useThisDirectory: "このフォルダを使用",
    parentDirectory: "上へ",
    searchDirectories: "サブフォルダを絞り込み",
    emptyDirectory: "サブフォルダがありません",

    composerPlaceholder: "指示を入力、@でファイル参照、画像貼付、または / でコマンド",
    composerBusyPlaceholder: "追記を入力（Enter でキューに追加）",
    composerBusyModEnterPlaceholder: (shortcut) => `追記を入力（${shortcut} でキューに追加）`,
    composerInterruptPlaceholder: "追記を入力（Enter でキューに追加）",
    interruptSendLabel: "中断して送信",
    selectionActions: "選択したテキスト",
    selectionAskSide: "サイド質問で聞く",
    selectionQuote: "返信に引用",
    quotedSelectionToast: "入力欄に引用しました",
    quotedContentLabel: "引用",
    removeQuote: "引用を削除",
    removeSlashCommand: (name) => `/${name} を削除`,
    insertQuoteAsText: "入力欄に展開",
    quotedLinesCount: (lines) => `${lines} 行`,
    workspaceFolderLabel: "作業フォルダ",
    cmdNew: "同じプロジェクトで新しいセッションを開始",
    cmdStop: "実行中のターンを停止",
    cmdModel: "モデルを表示または切り替え",
    cmdModelHint: "[モデル名]",
    cmdMode: "権限モードを表示または切り替え",
    cmdModeHint: "[モード]",
    cmdStatus: "セッションのフォルダ、モデル、コンテキスト使用量を表示",
    cmdSide: "サイド質問：このターンを止めず、セッションにも残さずに質問",
    cmdSideHint: "質問",
    cmdClaudeCompact: "会話履歴を圧縮してコンテキストを空ける",
    cmdClaudeCompactHint: "[残す要点]",
    cmdClaudeInit: "コードベースを分析して CLAUDE.md を作成",
    cmdReview: "現在の変更をレビュー",
    cmdPrComments: "現在の PR のコメントを読んで対応",
    cmdCodexCompact: "現在の会話を圧縮",
    cmdCodexReview: "現在のブランチまたは未コミットの変更をレビュー",
    cmdClearDraft: "入力中の下書きを消去",
    codexLockedRunningBanner: "送信できませんでした：このターンは ChatGPT / Codex デスクトップアプリで実行中です（下書きは保持）。あちらを停止して閉じた後に「再確認」するか、「フォークして続行」で下書きを引き継いで続けられます。",
    codexLockedIdleBanner: "送信できませんでした：このセッションは ChatGPT / Codex デスクトップアプリが書き込みロックを保持しています（待機中でもメモリに保持される場合があります・下書きは保持）。あちらを閉じた後に「再確認」するか、「フォークして続行」で下書きを引き継いで続けられます。",
    codexDesktopQueueRunningHint: "デスクトップのキューに追加済み · ターン終了後に自動開始",
    codexDesktopQueueIdleHint: "デスクトップのキューに送信済み · 約10秒以内に自動開始",
    forkAndContinue: "フォークして続行",
    recheckUnlock: "再確認",
    uploadingPromptLabel: "アップロードして送信中",
    desktopDrivenBanner: "現在ターミナル側で操作中です。引き継ぐとここから返信できます。",
    dropFilesHint: "ドロップして添付",
    canvasDropFilesTitle: "ドロップして添付",
    canvasDropFilesSubtitle: "画像・ファイル",
    commandsHeading: "スラッシュコマンド",
    filesHeading: "プロジェクトファイル",
    noMatchingFiles: "一致するファイルがありません",
    retryFailed: "再試行",
    discardFailed: "破棄",
    cycleModeHint: "Shift+Tab でモード切替",
    clearReviews: "クリア",

    loadEarlier: "以前の履歴を読み込む",
    loadingEarlier: "履歴を読み込み中",
    beginningOfSession: "セッションの先頭です",
    emptyTimeline: "準備完了です。下の入力欄からメッセージを送信してください。",
    entryRenderFailed: "この項目は表示できません",
    youLabel: "あなた",
    thoughtLabel: "思考プロセス",
    planLabel: "実行プラン",
    wrapUpLabel: "完了サマリー",
    forkFromHere: "ここからフォーク",
    copyMessage: "コピー",
    quoteMessage: "返信に引用",
    reuseMessage: "入力欄に再入力",
    pendingDelivery: "送信中",
    acceptedDelivery: "送信済み",
    failedDelivery: "送信失敗",
    expandSteps: (count) => `${count} 件のステップを表示`,
    collapseSteps: "折りたたむ",
    viewFullParams: "すべての引数を表示",
    toolParamsAria: "承認待ちのツール引数",
    openConsentUrl: "ブラウザで認証リンクを開く",
    urlConsentWarning: (url) => `既定のブラウザで外部リンクを開きますか？\n${url}`,
    submitAnswers: "回答を送信",
    otherOption: "その他（自由入力）",
    otherPlaceholder: "内容を入力",
    answerPlaceholder: "回答を入力",
    asyncQuestionBadge: "あとで回答可",
    replyAction: "回答する",
    subagentRunning: "サブエージェント実行中",
    subagentDone: "サブエージェント完了",
    subagentStopped: "停止済み",
    subagentPaused: "一時停止",
    subagentUnknown: "結果未確認",
    subagentWorking: "実行中",
    subagentFinished: "完了",
    subagentFailedShort: "失敗",
    subagentStepsCount: (count) => `${count} ステップ`,
    subagentWritingReply: "返信を作成中…",
    subagentThinking: "思考中…",
    subagentGroupTitle: (total, running, failed) => {
      const parts = [`${total} サブエージェント`];
      if (running > 0) parts.push(`${running} 実行中`);
      if (failed > 0) parts.push(`${failed} 失敗`);
      return parts.join(" · ");
    },
    subagentGroupShowMore: (hidden) => `残り ${hidden} 件を表示`,
    subagentGroupCollapse: "折りたたむ",
    workflowProgress: (completed, started) => `${completed} 完了 / ${started} 起動済み`,
    workflowStarting: "起動中…",
    showFullOutput: (hiddenLines, totalLines) => `すべて表示（先頭 ${hiddenLines} 行を省略、全 ${totalLines} 行）`,
    collapseOutput: "末尾のみ表示",
    newChapter: "新しいチャプター",
    yesterdayLabel: "昨日",

    turnOutlineLabel: "アウトライン移動",
    findInSession: "セッション内検索",
    exportMarkdown: "Markdown で書き出し",
    closeFind: "検索を閉じる",
    matchesCount: (count) => `${count} 件一致`,
    openInEditor: "外部で開く",
    openInCursor: "Cursor で開く",
    openInVsCode: "VS Code で開く",
    openInZed: "Zed で開く",
    openInTerminal: "システムターミナルで開く",
    moreSessionActions: "その他の操作",
    sessionNotFound: "セッションを同期中",
    connectingComputer: "コンピュータに接続中",

    diffViewMode: "差分表示モード",
    reviewPlaceholder: "この行へのレビューコメントを入力",
    saveComment: "コメント追加",
    cancelAction: "キャンセル",
    deleteComment: "削除",
    showFullDiff: (remainingLines) => `残りの差分 ${remainingLines} 行を表示`,

    tasksPillLabel: (done, total) => `${done}/${total} タスク`,
    subagentsPillLabel: (count, running) =>
      running > 0 ? `${count} サブ · ${running} 実行中` : `${count} サブエージェント`,
    viewChangesLabel: "変更を表示",
    viewErrorDetails: "詳細を表示",
    hideErrorDetails: "詳細を隠す",
    retryTurnAction: "再試行",
    switchModelAction: "モデルを切替",
    copyBranch: "ブランチ名をコピー",
    branchCopied: "ブランチ名をコピーしました",
    pathCopiedToast: "作業ディレクトリをコピーしました",
    titleCopiedToast: "タイトルをコピーしました",
    idCopiedToast: "セッション ID をコピーしました",
    exportedMarkdownToast: "Markdown を書き出しました",
    loadingHistory: "会話を読み込み中",
    turnElapsed: "このターン",
    sendingPrompt: "送信中",
    startingTurn: "エージェントを起動中",
    sendFailedKept: "送信できませんでした。入力と添付は残しています。修正して再送信してください。",
    offlineSendBlocked: "セッションに再接続中です。入力と添付は残しています。同期後に再送信してください。",
    firstMessageNotSent: (detail) => `セッションは作成されましたが、最初のメッセージは送信されませんでした：${detail}。内容はそのセッションの入力欄に戻しました。`,
    actionFailed: "コンピュータに届きませんでした。再試行してください。",
    wrapUpAppHint: "Claude アプリで操作",
    wrapUpSendFailed: "メッセージを送信できませんでした。再試行してください。",
    imageLabel: "画像",
    attachedImage: "添付画像",
    dismissNotice: "閉じる",
    sessionCardStates: { starting: "起動中", started: "起動済み", proposed: "提案済み（開始待ち）", failed: "起動失敗" },
    openSessionTitle: (title) => `「${title}」を開く`,
    findPrevious: "前の一致",
    findNext: "次の一致",
    noMatches: "一致なし",
    matchPosition: (index, total) => `${index} / ${total}`,
    retryModels: "モデルを再読込",
    loadingDirectory: "フォルダを読み込み中",
    directoryLoadFailed: "このフォルダを読み込めません",
    reconnectNow: "今すぐ再接続",
    connectionReconnecting: "再接続中",
    connectionOffline: "切断されました",
    connectionLocked: "パスワードが必要です",
    turnCancelled: "停止しました",
    turnMaxTokens: "出力上限に達したため応答が途中で終了しました",
    turnRefusal: "エージェントがこのリクエストを拒否しました",
    turnMaxRequests: "ターンあたりのリクエスト上限に達しました",
    permissionClosedUnknown: "終了（結果不明）",
    permissionCancelled: "キャンセル済み",
    permissionExpired: "期限切れ",
    permissionResolvedElsewhere: "別の場所で処理済み",
    permissionHostRestarted: "ホスト再起動（結果不明）",
    contextUsageNone: "コンテキスト使用量はまだありません",
    availableCommandsLabel: "利用可能なコマンド",
    configSummaryEmpty: "このセッションで変更できる設定はありません",
  },
};

/**
 * Note: Mandatory E2E accessibility labels (`选择模型`, `任务描述`, `开始会话`) stay invariant
 * across locales in `aria-label` so `apps/windows/scripts/model-ui-e2e.mjs` always finds them.
 */
export function useSessionCopy(): SessionCopy {
  const { locale } = useI18n();
  return COPY_BY_LOCALE[locale] ?? COPY_BY_LOCALE.zh;
}

/* ============================================================================
 * Slash Commands & `@file` Mention Parsing (delegated to `@linkshell/client-core`)
 * ============================================================================ */

export type SlashCommandItem = SlashCommandSpec;

/** Commands the new-session composer handles itself. */
export function newSessionCommands(
  _copy?: SessionCopy,
  locale: Locale = getDesktopLocale(),
): SlashCommandItem[] {
  return newSessionSlashCommands(locale);
}

/**
 * The composer's `/` menu: delegates to `@linkshell/client-core`'s unified slash command catalog
 * so Desktop gets all local controls (`/effort`, `/plan`, `/fast`, `/approvals`, `/fork`, `/rename`, `/diff`, …).
 */
export function buildSessionCommands(
  agent: string,
  advertised: readonly { name: string; description: string; hint?: string }[] = [],
  _copy: SessionCopy = COPY_BY_LOCALE.zh,
  options: {
    sideCommand?: string;
    config?: readonly SessionConfigOption[];
    capabilities?: Pick<AgentCapabilities, "side">;
    locale?: Locale;
  } = {},
): SlashCommandItem[] {
  return buildSlashCommands({
    agent,
    advertised,
    config: options.config,
    capabilities:
      options.capabilities ?? (options.sideCommand ? { side: true } : undefined),
    locale: options.locale ?? getDesktopLocale(),
  });
}

export function extractCommandQuery(text: string): string | null {
  return extractSlashQuery(text);
}

export function filterSlashCommands(
  commands: readonly SlashCommandItem[],
  query: string,
): SlashCommandItem[] {
  return matchSlashCommands(commands, query);
}

export function parseSlashCommandInput(
  text: string,
): { name: string; rest: string; normalized: string } | null {
  const parsed = parseSlashCommand(text);
  if (!parsed) return null;
  return {
    name: parsed.name,
    rest: parsed.args,
    normalized: parsed.normalized,
  };
}

export interface AtMentionMatch {
  start: number;
  end: number;
  query: string;
}

export function detectAtFileMention(text: string, caretOffset: number): AtMentionMatch | null {
  const safeCaret = Math.max(0, Math.min(caretOffset, text.length));
  const before = text.slice(0, safeCaret);
  const match = /(^|[\s([{'"`])@([^\s@'"`)\]}]*)$/.exec(before);
  if (!match) return null;
  const query = match[2] ?? "";
  if (query.includes("\n")) return null;
  const start = safeCaret - query.length - 1;
  // Reject double `@@` or mid-word handles like email addresses.
  if (start > 0 && before[start - 1] === "@") return null;
  // Extend replacement end across any trailing token characters when editing mid-mention.
  let end = safeCaret;
  while (end < text.length && !/[\s@'"`)\]},;:]/.test(text[end]!)) {
    end += 1;
  }
  return { start, end, query };
}

/* ============================================================================
 * Attachments & Outgoing Content Blocks
 * ============================================================================ */

import type { ComposerAttachment } from "@/core";
export type { ComposerAttachment };

const NATIVE_VISION_IMAGE = /^image\/(png|jpe?g|webp|gif)$/i;

/**
 * The type a browser gives a file comes from the system's registry of extensions: on Windows a
 * .md or .py often has none and a .ts is "video/vnd.dlna.mpeg-tts", so the bytes decide instead.
 */
export async function isUtf8Text(file: Blob): Promise<boolean> {
  if (file.size > MAX_INLINE_BYTES) return false;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return isUtf8TextBytes(bytes);
  } catch {
    return false;
  }
}

export interface DroppedFileItem {
  file: File;
  isDir: boolean;
}

/**
 * Extracts files from a drag-and-drop `DataTransfer`, preserving directory flags from
 * `webkitGetAsEntry()` so Finder-dropped folders are linked cleanly on local hosts and
 * rejected cleanly on remote hosts instead of failing with a raw `NotReadableError`.
 */
export function extractDroppedFiles(
  transfer: DataTransfer | null | undefined,
): DroppedFileItem[] {
  if (!transfer) return [];
  const items = Array.from(transfer.items ?? []);
  const files = Array.from(transfer.files ?? []);
  if (items.length > 0) {
    const out: DroppedFileItem[] = [];
    let fileIdx = 0;
    for (const item of items) {
      if (item.kind !== "file") continue;
      const withEntry = item as {
        webkitGetAsEntry?: () => { isDirectory?: boolean } | null;
      };
      const entry =
        typeof withEntry.webkitGetAsEntry === "function"
          ? withEntry.webkitGetAsEntry()
          : null;
      const file = item.getAsFile?.() ?? files[fileIdx];
      fileIdx += 1;
      if (file) {
        out.push({ file, isDir: entry?.isDirectory === true });
      }
    }
    if (out.length > 0) return out;
  }
  return files.map((file) => ({ file, isDir: false }));
}

export function formatQueuedEntrySummary(
  entry: Pick<QueueEntry, "text" | "images" | "attachments">,
  locale: Locale = getDesktopLocale(),
): string {
  const totalAttachments = Math.max(entry.attachments ?? 0, entry.images ?? 0);
  const nonImageAttachments = Math.max(0, totalAttachments - (entry.images ?? 0));
  let badge = "";
  if (totalAttachments > 0) {
    if (nonImageAttachments === 0) {
      badge =
        locale === "en"
          ? entry.images === 1
            ? "1 image"
            : `${entry.images} images`
          : locale === "ja"
            ? `画像 ${entry.images} 枚`
            : `${entry.images} 张图片`;
    } else {
      badge =
        locale === "en"
          ? totalAttachments === 1
            ? "1 attachment"
            : `${totalAttachments} attachments`
          : locale === "ja"
            ? `添付 ${totalAttachments} 件`
            : `${totalAttachments} 个附件`;
    }
  }
  const text = entry.text.trim();
  if (text && badge) return `${text} · ${badge}`;
  return text || badge;
}

export async function prepareComposerAttachment(
  rawFile: File,
  locale: Locale = getDesktopLocale(),
  options?: { localHostPath?: string; isDir?: boolean },
): Promise<ComposerAttachment> {
  const localPath = options?.localHostPath?.trim() || undefined;
  if (options?.isDir) {
    const displayName = rawFile.name || (localPath ? basenameOfPath(localPath) : "") || "folder";
    if (!localPath) {
      throw new Error(remoteFolderPasteUnsupportedMessage(displayName, locale));
    }
    return {
      id: crypto.randomUUID(),
      file: rawFile,
      name: displayName,
      mimeType: "inode/directory",
      size: 0,
      isImage: false,
      isDir: true,
      isText: false,
      uploadedPath: localPath,
    };
  }
  const rawMimeType = rawFile.type || "application/octet-stream";
  const isNativeImage = NATIVE_VISION_IMAGE.test(rawMimeType);

  // When the file already lives on this local host, non-vision files (and oversized images)
  // reference the real OS path directly via `resource_link` instead of duplicating into `session.cwd`.
  if (localPath && (!isNativeImage || rawFile.size > MAX_INLINE_BYTES)) {
    return {
      id: crypto.randomUUID(),
      file: rawFile,
      name: rawFile.name || basenameOfPath(localPath) || "attachment",
      mimeType: rawMimeType,
      size: rawFile.size,
      isImage: /^image\//i.test(rawMimeType),
      isText: false,
      uploadedPath: localPath,
    };
  }

  const mimeType = rawMimeType;
  const isImage = /^image\//i.test(mimeType);
  const isText = !isImage && (await isUtf8Text(rawFile));
  const previewUrl =
    isImage && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
      ? URL.createObjectURL(rawFile)
      : undefined;
  return {
    id: crypto.randomUUID(),
    file: rawFile,
    name: rawFile.name || "attachment",
    mimeType,
    size: rawFile.size,
    isImage,
    isText,
    previewUrl,
  };
}

function remoteFolderPasteUnsupportedMessage(name: string, locale: Locale): string {
  if (locale === "en") return `Pasting folder "${name}" to a remote computer is not supported`;
  if (locale === "ja") return `リモートコンピュータへのフォルダ「${name}」の貼り付けには対応していません`;
  return `暂不支持向远程电脑粘贴文件夹「${name}」`;
}

/**
 * Turns a file or folder returned by Electron's OS clipboard reader (Finder / Explorer copy)
 * into a composer attachment. Local host sessions reference the real disk path directly;
 * remote computer sessions read bytes through the authorized IPC bridge for upload/inlining.
 */
export async function prepareLocalPathAttachment(
  entry: DesktopClipboardFile,
  options: { isLocalHost: boolean; locale?: Locale },
): Promise<ComposerAttachment> {
  const locale = options.locale ?? getDesktopLocale();
  const mimeType =
    entry.mimeType || (entry.isDir ? "inode/directory" : "application/octet-stream");
  const displayName = entry.name || basenameOfPath(entry.path) || "attachment";
  const isNativeImage = !entry.isDir && NATIVE_VISION_IMAGE.test(mimeType);

  if (options.isLocalHost) {
    if (isNativeImage && entry.size <= MAX_INLINE_BYTES) {
      try {
        const data = await readDesktopClipboardFileBytes(entry.path);
        const bytes = base64ToBytes(data.base64);
        const file = new File([bytes], data.name || displayName, {
          type: data.mimeType || mimeType,
        });
        return await prepareComposerAttachment(file, locale, {
          localHostPath: entry.path,
        });
      } catch {
        // Fall through to linking the local path directly if inline preview read fails.
      }
    }
    return {
      id: crypto.randomUUID(),
      file: new File([], displayName, { type: mimeType }),
      name: displayName,
      mimeType,
      size: entry.size,
      isImage: !entry.isDir && /^image\//i.test(mimeType),
      isDir: entry.isDir || undefined,
      isText: false,
      uploadedPath: entry.path,
    };
  }

  if (entry.isDir) {
    throw new Error(remoteFolderPasteUnsupportedMessage(displayName, locale));
  }
  if (entry.size > MAX_INLINE_BYTES) {
    return {
      id: crypto.randomUUID(),
      name: displayName,
      file: new File([], displayName, { type: mimeType }),
      clipboardPath: entry.path,
      size: entry.size,
      isImage: /^image\//i.test(mimeType),
      mimeType,
      isText: false,
    };
  }
  const data = await readDesktopClipboardFileBytes(entry.path);
  const bytes = base64ToBytes(data.base64);
  const file = new File([bytes], data.name || displayName, {
    type: data.mimeType || mimeType,
  });
  return prepareComposerAttachment(file, locale);
}

function decodeFileUriForMatch(candidate: string): string | null {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "file:") return null;
    const decoded = decodeURIComponent(parsed.pathname);
    return /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
  } catch {
    return null;
  }
}

/**
 * True when the plain text on the paste event is empty (Explorer) or consists solely of the
 * filenames, paths, or `file://` URIs of the files currently on the OS clipboard (Finder / Linux).
 */
export function matchesFinderPastedText(
  pastedText: string,
  files: readonly DesktopClipboardFile[],
): boolean {
  if (files.length === 0) return false;
  const trimmed = pastedText.trim();
  if (!trimmed) return true;

  const allowed = new Set<string>();
  for (const file of files) {
    const name = file.name.trim();
    if (name) {
      allowed.add(name);
      const dotIdx = name.lastIndexOf(".");
      if (dotIdx > 0) allowed.add(name.slice(0, dotIdx));
    }
    const rawPath = file.path.trim();
    if (rawPath) {
      allowed.add(rawPath);
      allowed.add(rawPath.replace(/\\/g, "/"));
    }
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return true;

  for (const line of lines) {
    const unquoted =
      (line.startsWith("\"") && line.endsWith("\"")) ||
      (line.startsWith("'") && line.endsWith("'"))
        ? line.slice(1, -1)
        : line;
    if (allowed.has(unquoted) || allowed.has(unquoted.replace(/\\/g, "/"))) {
      continue;
    }
    if (unquoted.startsWith("file://")) {
      const decoded = decodeFileUriForMatch(unquoted);
      if (decoded && (allowed.has(decoded) || allowed.has(decoded.replace(/\\/g, "/")))) {
        continue;
      }
    }
    return false;
  }
  return true;
}

export function revokeAttachmentPreviews(attachments: readonly ComposerAttachment[]): void {
  if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
  for (const item of attachments) {
    if (item.previewUrl) {
      try {
        URL.revokeObjectURL(item.previewUrl);
      } catch {
        // Ignore already-revoked object URLs.
      }
    }
  }
}

async function* attachmentChunks(item: ComposerAttachment) {
  let revision: string | undefined;
  for (let offset = 0; offset < item.size; offset += UPLOAD_CHUNK_RAW_BYTES) {
    const length = Math.min(UPLOAD_CHUNK_RAW_BYTES, item.size - offset);
    if (item.clipboardPath) {
      const chunk = await readDesktopClipboardFileBytes(item.clipboardPath, { offset, length, size: item.size, revision });
      if (!chunk.revision || chunk.size !== item.size) throw new Error(item.name);
      revision = chunk.revision;
      yield chunk.base64;
    } else {
      yield await fileToBase64(item.file.slice(offset, offset + length));
    }
  }
}

type OptionalAgentCapabilities = AgentInfo["capabilities"] | undefined;

export function attachmentsNeedUpload(
  attachments: readonly ComposerAttachment[],
  capabilities?: OptionalAgentCapabilities,
): boolean {
  return coreAttachmentsNeedUpload(attachments, capabilities);
}

/**
 * Builds canonical `ContentBlock[]` for `sessions.prompt` / `createSession` via
 * `@linkshell/client-core/attachments` (supporting chunked `fs.upload`, `resource_link` reuse,
 * and per-attachment upload caching across retries).
 */
export async function buildPromptContentBlocks(options: {
  text: string;
  pastedBlocks: readonly PastedTextBlock[];
  attachments: readonly ComposerAttachment[];
  capabilities?: OptionalAgentCapabilities;
  uploadDir?: string;
  uploadCache?: Map<string, string> | WeakMap<File, string>;
  callUpload?: UploadCall;
  locale?: Locale;
}): Promise<ContentBlock[]> {
  const {
    text,
    pastedBlocks,
    attachments,
    capabilities,
    uploadDir,
    uploadCache,
    callUpload,
    locale = getDesktopLocale(),
  } = options;

  const isIdMap = uploadCache instanceof Map;
  const idCache = isIdMap ? uploadCache : new Map<string, string>();
  if (uploadCache && !isIdMap) {
    for (const item of attachments) {
      const existing = uploadCache.get(item.file);
      if (existing) idCache.set(item.id, existing);
    }
  }

  const inputs: ComposerAttachmentInput[] = attachments.map((item) => ({
    id: item.id,
    name: item.name,
    mimeType: item.mimeType,
    size: item.size,
    isText: item.isText,
    uploadedPath: item.uploadedPath,
    readChunks: item.size > MAX_INLINE_BYTES && item.inlineBase64 === undefined && item.inlineText === undefined
      ? () => attachmentChunks(item) : undefined,
    readBase64: () =>
      item.inlineBase64 !== undefined ? Promise.resolve(item.inlineBase64) : fileToBase64(item.file),
    readText: item.isText
      ? () => (item.inlineText !== undefined ? Promise.resolve(item.inlineText) : item.file.text())
      : undefined,
  }));

  const blocks = await coreBuildPromptContentBlocks({
    text,
    pastedBlocks,
    attachments: inputs,
    capabilities,
    uploadDir,
    uploadCache: idCache,
    callUpload,
    locale,
  });

  if (uploadCache && !isIdMap) {
    for (const item of attachments) {
      const uploaded = idCache.get(item.id);
      if (uploaded) uploadCache.set(item.file, uploaded);
    }
  }

  return blocks;
}

function base64ToBytes(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let at = 0; at < binary.length; at += 1) {
    bytes[at] = binary.charCodeAt(at);
  }
  return bytes;
}

/**
 * Restores composer text and ALL attachment block types (`image`, `audio`, `resource`,
 * `resource_link`) when taking a queued message back into the composer for editing.
 */
export function restoreComposerDraftFromBlocks(blocks: readonly ContentBlock[]): {
  text: string;
  attachments: ComposerAttachment[];
} {
  const restored = restoreDraftFromBlocks(blocks);
  const attachments: ComposerAttachment[] = [];
  for (const item of restored.attachments) {
    if (item.kind === "image") {
      const bytes = base64ToBytes(item.data);
      const file = new File([bytes], item.name, { type: item.mimeType });
      attachments.push({
        id: crypto.randomUUID(),
        file,
        name: item.name,
        mimeType: item.mimeType,
        size: file.size,
        isImage: true,
        isText: false,
        inlineBase64: item.data,
        previewUrl:
          typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
            ? URL.createObjectURL(file)
            : undefined,
      });
    } else if (item.kind === "audio") {
      const bytes = base64ToBytes(item.data);
      const file = new File([bytes], item.name, { type: item.mimeType });
      attachments.push({
        id: crypto.randomUUID(),
        file,
        name: item.name,
        mimeType: item.mimeType,
        size: file.size,
        isImage: false,
        isText: false,
        inlineBase64: item.data,
      });
    } else if (item.kind === "resource") {
      if (item.text !== undefined) {
        const file = new File([item.text], item.name, { type: item.mimeType });
        attachments.push({
          id: crypto.randomUUID(),
          file,
          name: item.name,
          mimeType: item.mimeType,
          size: file.size,
          isImage: false,
          isText: true,
          inlineText: item.text,
        });
      } else if (item.blob !== undefined) {
        const bytes = base64ToBytes(item.blob);
        const file = new File([bytes], item.name, { type: item.mimeType });
        attachments.push({
          id: crypto.randomUUID(),
          file,
          name: item.name,
          mimeType: item.mimeType,
          size: file.size,
          isImage: false,
          isText: false,
          inlineBase64: item.blob,
        });
      }
    } else if (item.kind === "resource_link") {
      const mimeType = item.mimeType ?? "application/octet-stream";
      const file = new File([], item.name, { type: mimeType });
      attachments.push({
        id: crypto.randomUUID(),
        file,
        name: item.name,
        mimeType,
        size: 0,
        isImage: /^image\//i.test(mimeType),
        isDir: mimeType === "inode/directory" || undefined,
        isText: false,
        uploadedPath: item.uri,
      });
    }
  }
  return { text: restored.text, attachments };
}

/**
 * Turns content taken back from the queue into composer attachments again, preserving
 * `image`, `audio`, `resource`, and `resource_link` blocks via `@linkshell/client-core`.
 */
export function attachmentsFromBlocks(blocks: readonly ContentBlock[]): ComposerAttachment[] {
  return restoreComposerDraftFromBlocks(blocks).attachments;
}

const searchTextCache = new WeakMap<TimelineItem, string>();
const searchTextLowerCache = new WeakMap<TimelineItem, string>();

/** Everything a person could be looking for in an item, folded tool output included (ported from the web client). */
export function timelineItemSearchText(item: TimelineItem): string {
  const cached = searchTextCache.get(item);
  if (cached !== undefined) return cached;
  let result: string;
  switch (item.kind) {
    case "user":
      result = [
        userMessageView(item.blocks).text,
        ...item.blocks.flatMap((block) => {
          if (block.type === "resource_link") return [block.name, block.uri];
          if (block.type === "resource") return [block.resource.uri];
          return [];
        }),
        ...(item.agentMessages?.flatMap((mail) => [mail.sender, mail.summary, mail.body]) ?? []),
      ]
        .filter(Boolean)
        .join("\n");
      break;
    case "agent":
      result = item.text || item.questions?.map(q => q.title).join("\n") || "";
      break;
    case "thought":
      result = item.text;
      break;
    case "error": {
      const shown = presentError(item, getDesktopLocale());
      result = [item.message, shown.title, shown.hint, shown.detail].filter(Boolean).join("\n");
      break;
    }
    case "notice":
      result = [item.title, item.detail].filter(Boolean).join("\n");
      break;
    case "plan":
      result = [item.title, item.markdown, item.explanation, ...item.entries.map((entry) => entry.content)]
        .filter(Boolean)
        .join("\n");
      break;
    case "permission-result":
      result = [item.title, item.optionName].filter(Boolean).join("\n");
      break;
    case "tool": {
      const label = toolLabel(item, getDesktopLocale());
      const changes = item.content.flatMap((entry) => {
        if (entry.type === "diff") return [entry.path, entry.oldText ?? "", entry.newText];
        if (entry.type === "patch") return [entry.path, entry.movePath ?? "", entry.diff];
        if (entry.type === "content" && entry.content.type === "text") return [entry.content.text];
        return [];
      });
      result = [
        item.title,
        toolLabelText(label, { note: true }),
        label.action === "command" ? toolCommand(item) : undefined,
        label.action === "plan" ? proposedPlan(item) : undefined,
        toolOutput(item),
        ...changes,
      ]
        .filter(Boolean)
        .join("\n");
      break;
    }
    default:
      result = "";
      break;
  }
  searchTextCache.set(item, result);
  return result;
}

/** Fast cached lowercase substring match so `⌘F` only expands/highlights actually matching items. */
export function timelineItemMatchesQuery(item: TimelineItem, lowerNeedle: string): boolean {
  if (!lowerNeedle) return false;
  let lower = searchTextLowerCache.get(item);
  if (lower === undefined) {
    lower = timelineItemSearchText(item).toLowerCase();
    searchTextLowerCache.set(item, lower);
  }
  return lower.includes(lowerNeedle);
}

const FENCED_CODE_RE = /(?:^|\n)[ \t]{0,3}(?:`{3,}|~{3,})/;
const hasCodeBlockCache = new WeakMap<TimelineItem, boolean>();

/**
 * True when a timeline item contains a fenced Markdown code block.
 * Used to lift `content-visibility: auto` paint-containment so sticky `.ls-code-header` bars work.
 */
export function timelineItemHasCodeBlock(item: TimelineItem): boolean {
  const cached = hasCodeBlockCache.get(item);
  if (cached !== undefined) return cached;
  let result: boolean;
  switch (item.kind) {
    case "agent":
    case "thought":
      result = FENCED_CODE_RE.test(item.text);
      break;
    case "user":
      result = FENCED_CODE_RE.test(userMessageView(item.blocks).text);
      break;
    case "plan":
      result = Boolean(item.markdown && FENCED_CODE_RE.test(item.markdown));
      break;
    case "tool": {
      const plan = proposedPlan(item);
      result = Boolean(plan && FENCED_CODE_RE.test(plan));
      break;
    }
    default:
      result = false;
      break;
  }
  hasCodeBlockCache.set(item, result);
  return result;
}

const promptHistoryCache = new WeakMap<readonly TimelineItem[], readonly string[]>();

/**
 * Extracts previously sent user prompts from the current session's timeline (oldest -> newest,
 * skipping empty/hidden messages and collapsing adjacent duplicates) for composer `↑ / ↓` recall.
 */
export function extractUserPromptHistory(
  items: readonly TimelineItem[] | undefined,
): readonly string[] {
  if (!items || items.length === 0) return [];
  const cached = promptHistoryCache.get(items);
  if (cached) return cached;
  const prompts: string[] = [];
  for (const item of items) {
    if (item.kind !== "user") continue;
    const view = userMessageView(item.blocks);
    if (view.hidden) continue;
    const text = view.text.trim();
    if (!text) continue;
    if (prompts.at(-1) !== text) {
      prompts.push(text);
    }
  }
  promptHistoryCache.set(items, prompts);
  return prompts;
}

/* ============================================================================
 * Path & Config Formatting Helpers
 * ============================================================================ */

export function shortenHomePath(path: string, home?: string): string {
  if (!path) return "";
  if (home && (path === home || path.startsWith(`${home}/`) || path.startsWith(`${home}\\`))) {
    const rest = path.slice(home.length);
    return rest ? `~${rest}` : "~";
  }
  return path;
}

export function basenameOfPath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? (path || "/");
}

export function parentOfPath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (!trimmed || trimmed === "/" || /^[A-Za-z]:$/.test(trimmed)) return trimmed || "/";
  const sep = trimmed.includes("\\") ? "\\" : "/";
  const idx = trimmed.lastIndexOf(sep);
  if (idx <= 0) return sep === "\\" ? `${trimmed.slice(0, 2)}\\` : "/";
  const parent = trimmed.slice(0, idx);
  return /^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent;
}

export function resolveFileHrefTarget(
  href: string,
  cwd?: string,
): { path: string; line?: number; endLine?: number } | null {
  const parsed = parseFileLink(href, cwd, { allowRelativeWithoutBase: true });
  if (!parsed) return null;
  return {
    path: parsed.path,
    line: parsed.line,
    endLine: parsed.endLine,
  };
}

export function formatFileTargetTooltip(
  target: { path: string; line?: number; endLine?: number },
  cwd?: string,
): string {
  let display = target.path;
  if (cwd) {
    const normPath = target.path.replace(/\\/g, "/");
    const normCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normCwd) {
      const isWin = /^[A-Za-z]:\//.test(normPath) || /^[A-Za-z]:\//.test(normCwd);
      const cmpPath = isWin ? normPath.toLowerCase() : normPath;
      const cmpCwd = isWin ? normCwd.toLowerCase() : normCwd;
      if (cmpPath.startsWith(`${cmpCwd}/`)) {
        display = normPath.slice(normCwd.length + 1);
      }
    }
  }
  if (target.line && target.line > 0) {
    return target.endLine && target.endLine > target.line
      ? `${display}:${target.line}-${target.endLine}`
      : `${display}:${target.line}`;
  }
  return display;
}

export function localizedValueName(
  raw: string,
  locale: Locale = getDesktopLocale(),
): string {
  return coreFormatOptionValueName(raw, locale);
}

export function formatModelOptionLabel(
  entry: { value?: string; name: string; description?: string; group?: string },
  locale: Locale = getDesktopLocale(),
): string {
  return formatModelListItem(entry, locale);
}

export function configOptionDisplayLabel(
  option: SessionConfigOption,
  locale: Locale = getDesktopLocale(),
): string {
  if (option.category === "model") {
    return formatModelChipLabel(option, locale);
  }
  const values = option.values.map((v) => v.value).sort();
  if (values.length === 2 && values[0] === "off" && values[1] === "on") {
    const title = formatConfigOptionLabel(option, locale);
    return option.current === "on"
      ? `${title} · ${formatConfigValueLabel(option, "on", locale)}`
      : title;
  }
  return formatConfigValueLabel(option, option.current, locale);
}

export function configValueDisplayName(
  option: Pick<SessionConfigOption, "category"> & { id?: string },
  entry: { value: string; name: string; description?: string; group?: string },
  locale: Locale = getDesktopLocale(),
): string {
  return formatConfigValueLabel(
    { id: option.id ?? option.category, category: option.category, values: [entry] },
    entry.value,
    locale,
  );
}

export function configCategoryIcon(
  category: SessionConfigOption["category"],
  currentValue?: string,
  optionId?: string,
): DesktopIconName {
  const id = optionId?.trim().toLowerCase();
  if (id === "plan") return "list-checks";
  if (id === "fast" || id === "service_tier") return "sparkles";
  switch (category) {
    case "model":
      return "sparkles";
    case "mode":
      return currentValue &&
        (isRiskyConfigValue(currentValue) || /(auto|accept)/i.test(currentValue))
        ? "unlock"
        : "shield";
    case "effort":
      return "sliders";
    default:
      return "settings";
  }
}

export function isLocalDesktopConnection(connection: Connection | undefined): boolean {
  return Boolean(connection && connection.computer.key === DESKTOP_LOCAL);
}

/* ============================================================================
 * Timeline Workflow Deduplication, Subagent Enrichment & Clock Formatting
 * ============================================================================ */

/**
 * Keeps paginated workflow worker placeholders out of the main conversation (exact `toolCallId`
 * and explicit `parentToolCallId` chains only, matching `docs/v2/claude-activity.md`), and
 * enriches surviving subagent/workflow items with metadata from `sessions.subagents` and the
 * workflow roster while preserving object identity for unchanged items.
 */
interface CachedEnrichedSubagent {
  name?: string;
  agentType?: string;
  task?: string;
  state?: string;
  nativeSessionId?: string;
  canCancel?: boolean;
  workflow?: Workflow;
  enriched: TimelineItem;
}

// Preserves exact object & `detail` identity across 60 Hz streaming renders whenever an enriched
// subagent/workflow item's metadata hasn't changed, keeping React.memo hits intact.
const enrichedSubagentCache = new WeakMap<TimelineItem, CachedEnrichedSubagent>();

export function desktopTimelineItems(
  items: TimelineItem[],
  records: WorkflowRecords | undefined,
  listed: SubagentInfo[] | undefined,
): TimelineItem[] {
  const hasRecords = Boolean(records && Object.keys(records).length > 0);
  const hasListed = Boolean(listed && listed.length > 0);
  if (!hasRecords && !hasListed) return items;

  const workflows = new Map<string, Workflow>();
  const parents = new Map<string, string>();
  const children = new Set<string>();
  const entries = new Map(listed?.map((entry) => [entry.toolCallId, entry]));

  const visit = (list: TimelineItem[], parent?: string) => {
    for (const item of list) {
      if (item.kind !== "tool") continue;
      if (parent) parents.set(item.id, parent);
      if (item.detail?.type === "subagent" && item.detail.workflow) {
        workflows.set(item.id, item.detail.workflow);
      }
      if (item.sub) visit(item.sub.items, item.id);
    }
  };
  visit(items);

  for (const entry of listed ?? []) {
    if (entry.parentToolCallId) parents.set(entry.toolCallId, entry.parentToolCallId);
    if (entry.workflow) workflows.set(entry.toolCallId, entry.workflow);
  }
  for (const record of Object.values(records ?? {})) {
    workflows.set(record.toolCallId, record.workflow);
  }
  for (const [call, workflow] of workflows) {
    for (const agent of workflow.agents ?? []) {
      if (agent.toolCallId) parents.set(agent.toolCallId, call);
    }
  }
  for (const call of parents.keys()) {
    const seen = new Set([call]);
    let parent = parents.get(call);
    while (parent && !seen.has(parent)) {
      if (workflows.has(parent)) {
        children.add(call);
        break;
      }
      seen.add(parent);
      parent = parents.get(parent);
    }
  }

  let changed = false;
  const out: TimelineItem[] = [];
  for (const item of items) {
    if (item.kind !== "tool") {
      out.push(item);
      continue;
    }
    if (children.has(item.id)) {
      changed = true;
      continue;
    }
    const workflow = workflows.get(item.id);
    const entry = entries.get(item.id);
    if (!workflow && !entry) {
      out.push(item);
      continue;
    }
    const detail = item.detail?.type === "subagent" ? item.detail : undefined;
    const nextName = detail?.name ?? entry?.name;
    const nextAgentType = detail?.agentType ?? entry?.agentType;
    const nextTask = detail?.task ?? records?.[item.id]?.task ?? entry?.task;
    const nextState =
      detail?.state ??
      entry?.state ??
      // The computer's record knows a returned call's agent is done, as the phone reads it.
      (entry ? (entry.running ? "running" : entry.failed ? "failed" : "completed") : undefined);
    const nextNativeSessionId = detail?.nativeSessionId ?? entry?.nativeSessionId;
    const nextCanCancel = detail?.canCancel ?? entry?.canCancel;
    const nextWorkflow = workflow ?? detail?.workflow;

    if (
      detail &&
      detail.action === "spawn" &&
      detail.name === nextName &&
      detail.agentType === nextAgentType &&
      detail.task === nextTask &&
      detail.state === nextState &&
      detail.nativeSessionId === nextNativeSessionId &&
      detail.canCancel === nextCanCancel &&
      detail.workflow === nextWorkflow
    ) {
      out.push(item);
      continue;
    }

    changed = true;
    const prevCached = enrichedSubagentCache.get(item);
    if (
      prevCached &&
      prevCached.name === nextName &&
      prevCached.agentType === nextAgentType &&
      prevCached.task === nextTask &&
      prevCached.state === nextState &&
      prevCached.nativeSessionId === nextNativeSessionId &&
      prevCached.canCancel === nextCanCancel &&
      prevCached.workflow === nextWorkflow
    ) {
      out.push(prevCached.enriched);
      continue;
    }

    const enriched: TimelineItem = {
      ...item,
      detail: {
        ...detail,
        type: "subagent",
        action: "spawn",
        ...(nextName !== undefined ? { name: nextName } : {}),
        ...(nextAgentType !== undefined ? { agentType: nextAgentType } : {}),
        ...(nextTask !== undefined ? { task: nextTask } : {}),
        ...(nextState !== undefined ? { state: nextState } : {}),
        ...(nextNativeSessionId !== undefined ? { nativeSessionId: nextNativeSessionId } : {}),
        ...(nextCanCancel !== undefined ? { canCancel: nextCanCancel } : {}),
        ...(nextWorkflow !== undefined ? { workflow: nextWorkflow } : {}),
      },
    };
    enrichedSubagentCache.set(item, {
      name: nextName,
      agentType: nextAgentType,
      task: nextTask,
      state: nextState,
      nativeSessionId: nextNativeSessionId,
      canCancel: nextCanCancel,
      workflow: nextWorkflow,
      enriched,
    });
    out.push(enriched);
  }
  return changed ? out : items;
}

function stripMarkdownPreview(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/[#*_`>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Concise one-line live activity and step count from a subagent's nested timeline. */
export function summarizeSubagentActivity(
  item: ToolItem,
  copy: Pick<SessionCopy, "subagentThinking" | "subagentWritingReply">,
  locale: Locale = getDesktopLocale(),
): { activity?: string; stepCount: number } {
  const children = item.sub?.items;
  if (!children || children.length === 0) return { stepCount: 0 };
  let stepCount = 0;
  let activity: string | undefined;
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i]!;
    if (child.kind === "tool") stepCount += 1;
    if (activity !== undefined) continue;
    if (child.kind === "tool") {
      activity = toolLabelText(toolLabel(child, locale));
    } else if (child.kind === "thought" && child.streaming) {
      activity = copy.subagentThinking;
    } else if (child.kind === "agent" && child.text.trim()) {
      activity = child.streaming
        ? copy.subagentWritingReply
        : stripMarkdownPreview(child.text).slice(0, 120);
    }
  }
  return { activity, stepCount };
}

/** Compact clock label for timeline gaps (> 15 minutes between turns). */
export function formatTimelineClock(
  ts: number,
  now: number,
  locale: Locale,
  yesterdayLabel: string,
): string {
  const date = new Date(ts);
  const current = new Date(now);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const time = `${hh}:${mm}`;
  const sameDay =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate();
  if (sameDay) return time;
  const yesterday = new Date(current.getFullYear(), current.getMonth(), current.getDate() - 1);
  if (
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  ) {
    return `${yesterdayLabel} ${time}`;
  }
  const month = date.getMonth() + 1;
  const day = date.getDate();
  if (date.getFullYear() === current.getFullYear()) {
    return locale === "en" ? `${month}/${day} ${time}` : `${month}月${day}日 ${time}`;
  }
  return `${date.getFullYear()}/${month}/${day} ${time}`;
}

/** Exact localized hover timestamp (`YYYY-MM-DD HH:mm:ss` via `Intl.DateTimeFormat`). */
export function formatExactTimestamp(
  ts: number,
  locale: Locale = getDesktopLocale(),
): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "";
  const tag = locale === "zh" ? "zh-CN" : locale === "ja" ? "ja-JP" : "en-CA";
  const parts = new Intl.DateTimeFormat(tag, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  const rawHour = part("hour");
  const hour = rawHour === "24" ? "00" : rawHour;
  return `${part("year")}-${part("month")}-${part("day")} ${hour}:${part("minute")}:${part("second")}`;
}

/** Formats a session's user prompts and assistant replies into a portable Markdown report. */
export function formatSessionAsMarkdown(
  title: string,
  cwd: string | undefined,
  items: readonly TimelineItem[],
): string {
  const sections: string[] = [`# ${title || "LinkShell Session"}`];
  if (cwd) {
    sections.push(`> \`${cwd}\``);
  }
  for (const item of items) {
    if (item.kind === "user") {
      const text = userMessageView(item.blocks).text.trim();
      if (!text) continue;
      sections.push(`## User\n\n${text}`);
    } else if (item.kind === "agent") {
      const text = item.text.trim();
      if (!text) continue;
      sections.push(`## Assistant\n\n${text}`);
    }
  }
  return `${sections.join("\n\n---\n\n")}\n`;
}

export function downloadTextFile(filename: string, content: string, mime = "text/markdown;charset=utf-8"): void {
  if (typeof document === "undefined") return;
  const safeName =
    Array.from(filename.trim())
      .map((ch) => (ch.charCodeAt(0) < 32 ? "_" : ch))
      .join("")
      .replace(/[\\/:*?"<>|]+/g, "_")
      .slice(0, 80) || "session.md";
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = safeName;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
