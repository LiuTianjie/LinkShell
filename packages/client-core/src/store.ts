import { createStore, type StoreApi } from "zustand/vanilla";
import {
  RpcError,
  RPC_METHOD_NOT_FOUND,
  asyncQuestionReply,
  type AsyncQuestion,
  type ContentBlock,
  type BackgroundTask,
  type MachineInfo,
  type MethodResult,
  type ProjectSummary,
  type QueuedMessage,
  type QuestionAnswer,
  type SessionEvent,
  type SessionSummary,
  type SessionNotice,
  type PendingPermissionSummary,
  type SubagentInfo,
  type GitInfo,
  type WorktreeEntry,
  type SideChat,
} from "@linkshell/wire";
import { extractRpcErrorCode } from "./action-errors.js";
import type { HostLink, LinkStatus } from "./host-link.js";
import { resolveSessionPreferences, type SessionPreferencesStore } from "./session-preferences.js";
import { applyTaskEvent, mergeTaskList, type TaskRecords } from "./tasks.js";
import { reconnectOf } from "./errors.js";
import { applyWorkflowEvent, mergeWorkflowList, type WorkflowRecords } from "./workflows.js";
import {
  applyOptimisticBargeIn,
  emptyLiveState,
  isLiveMemoryUnsupportedError,
  reduceLiveAudioFlush,
  reduceLiveCapabilities,
  reduceLiveConfirmRequired,
  reduceLiveMemory,
  reduceLiveOverlay,
  reduceLiveStarted,
  reduceLiveState,
  reduceLiveTranscript,
  reduceLiveUsage,
  resetLiveSession,
  type LiveActions,
  type LiveSessionState,
} from "./live.js";
import {
  addOptimisticMessage,
  applyEvents,
  emptyView,
  findTool,
  localMessagePosition,
  type LocalMessagePosition,
  markMessageFailed,
  markMessageAccepted,
  prependEvents,
  removeItem,
  restoreLocalMessage,
  startWindow,
  type SessionView,
} from "./timeline.js";

export interface ClientState {
  status: LinkStatus;
  /** Why the link is down, in words for people. */
  statusDetail?: string;
  machine?: MachineInfo;
  sessions: Record<string, SessionSummary>;
  /** True once the first session list has arrived (distinguishes "loading" from "empty"). */
  sessionsLoaded: boolean;
  /**
   * True ONLY after a remote `sessions.list` completed on the current online connection.
   * Stays `false` after local snapshot hydration and resets to `false` on disconnect/lock.
   */
  sessionsSynced: boolean;
  sessionsError?: string;
  sessionsNextBefore?: number;
  sessionsNextBeforeId?: string;
  archivedNextBefore?: number;
  archivedNextBeforeId?: string;
  notices: Record<string, (SessionNotice & { id: string })[]>;
  interactions: Record<string, PendingPermissionSummary[]>;
  projects: ProjectSummary[];
  views: Record<string, SessionView>;
  /** Sessions currently subscribed (on screen). */
  open: Record<string, true>;
  /** Sessions whose history backlog has fully arrived since they were opened. */
  ready: Record<string, true>;
  /** Sessions fetching a page of earlier history right now. */
  loadingEarlier: Record<string, true>;
  /** The sub-agents each session started, newest first, as last fetched (`loadSubagents`). */
  subagents: Record<string, SubagentInfo[]>;
  /** Complete workflow snapshots, including runs outside the loaded history window. */
  workflows: Record<string, WorkflowRecords>;
  tasks: Record<string, TaskRecords>;
  /**
   * Sub-agent conversations opened on their own (`openSubagent`), by
   * `subagentKey`: a view holding the call that started it, whose `sub` is the
   * conversation. They don't depend on what part of the session is loaded.
   */
  subagentViews: Record<string, SessionView>;
  /** Unsent or failed messages, by client message id. */
  outbox: Record<string, { sessionId: string; content: ContentBlock[] }>;
  /**
   * Messages sent while a turn runs, on their way to the session's queue:
   * shown at the end of it until the host has them.
   */
  queueing: Record<string, QueueEntry[]>;
  /** Local feedback until the host reports a turn or a queue entry for this send. */
  promptProgress: Record<string, PromptProgress>;
  /** Most recent prompt rejected by an external desktop writer lock on a multi-client session (e.g. Codex). */
  externalLockRejections?: Record<string, { clientMessageId: string; reason?: string }>;
  /** Each session's open side conversations, oldest first (`loadSides`, then kept live). */
  sides: Record<string, SideChat[]>;
  /** LinkShell Live state (additive; populated when target host advertises `capabilities.live`). */
  live: LiveSessionState;
}

export interface PromptProgress {
  clientMessageId: string;
  phase: "sending" | "starting";
  afterSeq: number;
}

/** A message in a session's queue, or (`pending`) one this device has sent there and the host hasn't confirmed. */
export interface QueueEntry extends QueuedMessage {
  pending?: boolean;
}

/** The session's queue as it is shown: what the host holds, then what is still on its way there. */
export function shownQueue(queue: QueuedMessage[] | undefined, queueing: QueueEntry[] | undefined): QueueEntry[] {
  const held = queue ?? [];
  if (!queueing?.length) return held;
  const known = new Set(held.map((entry) => entry.clientMessageId));
  return [...held, ...queueing.filter((entry) => !known.has(entry.clientMessageId))];
}

export interface ClientActions extends LiveActions {
  dismissNotice(sessionId: string, id: string): void;
  connect(): void;
  disconnect(): void;
  /** Immediately writes any pending debounced state snapshot to `snapshotStorage`. */
  flushSnapshot(): void;
  /** Gives the computer's access password while `status` is `locked`; throws when it's wrong. */
  unlock(password: string): Promise<void>;
  refresh(): Promise<void>;
  openSession(sessionId: string): void;
  closeSession(sessionId: string): void;
  /**
   * Sends a message. While a turn is running it waits in the session's queue
   * (`summary.queue`) and goes out when the turn ends; `now` sends it at once
   * instead, the agent's own way (into the running turn where it can be).
   * `clientMessageId`: the caller's own idempotency key (a retried watch command reuses its id), else a new one.
   * `confirmBeforeShow`: defer inserting optimistic timeline/queue entries until the host confirms delivery
   * (used for externally writer-locked Codex sessions so rejected sends never leave ghost bubbles).
   * `onExternalLock`: invoked when the host rejects the prompt specifically because an external desktop app
   * holds the session's writer lock (`busy` + multi-client `driver === "desktop"`).
   */
  send(
    sessionId: string,
    content: ContentBlock[],
    options?: {
      now?: boolean;
      steer?: boolean;
      clientMessageId?: string;
      confirmBeforeShow?: boolean;
      onExternalLock?: (reason?: string) => void;
    },
  ): Promise<MethodResult<"sessions.prompt">["delivery"] | "failed">;
  retry(clientMessageId: string): Promise<void>;
  discard(clientMessageId: string): void;
  respond(sessionId: string, requestId: string, optionId: string): Promise<void>;
  /** Answers the questions of a pending request (one whose `questions` are set). */
  answer(sessionId: string, requestId: string, answers: QuestionAnswer[]): Promise<void>;
  /** Answers an async question immediately, without putting it behind the active turn. */
  answerAsync(sessionId: string, question: AsyncQuestion, answer: string): Promise<void>;
  cancel(sessionId: string): Promise<void>;
  takeover(sessionId: string): Promise<void>;
  /** Hands a handoff session back so the desktop can pick it up again. */
  release(sessionId: string): Promise<void>;
  setConfig(sessionId: string, optionId: string, value: string): Promise<void>;
  /**
   * The models a new session of `agent` could start on, and its default
   * (`agents.models`). Empty when the agent can't tell yet or the computer's
   * host is too old to be asked: then there is nothing to choose.
   */
  agentModels(agent: string, cwd?: string, model?: string, refresh?: boolean): Promise<MethodResult<"agents.models">>;
  /**
   * `worktree`: start in a new git worktree of the project instead of its working directory.
   * `model`: one of `agentModels`; absent, the agent's own default.
   */
  createSession(input: {
    agent: string;
    cwd: string;
    prompt?: ContentBlock[];
    clientMessageId?: string;
    requestId?: string;
    worktree?: boolean;
    model?: string;
    config?: Record<string, string>;
  }): Promise<SessionSummary>;
  /**
   * A new session that starts with this one's conversation (through the turn
   * of `itemId` when given), in the same directory or in a new worktree. The
   * new session is opened; the original is untouched.
   */
  forkSession(sessionId: string, options?: { itemId?: string; worktree?: boolean }): Promise<SessionSummary>;
  /** What git says about a directory on the computer (undefined: not a repository). */
  gitInfo(path: string): Promise<GitInfo | undefined>;
  /** The worktrees LinkShell made for sessions. */
  listWorktrees(): Promise<WorktreeEntry[]>;
  removeWorktree(path: string, force?: boolean): Promise<void>;
  /** Drops a message still waiting in the host's queue. */
  unqueue(sessionId: string, clientMessageId: string): Promise<boolean>;
  /** Takes a queued message back to edit it: removes it from the queue and returns what it said. */
  takeQueued(sessionId: string, clientMessageId: string): Promise<ContentBlock[] | undefined>;
  /** Sends a queued message (the first, or the one named) now, stopping the running turn if it has to. */
  sendQueuedNow(sessionId: string, clientMessageId?: string): Promise<void>;
  /** Puts the queue in this order. */
  reorderQueue(sessionId: string, clientMessageIds: string[]): Promise<void>;
  archive(sessionId: string, archived: boolean): Promise<void>;
  rename(sessionId: string, title: string): Promise<void>;
  /** `worktree`: what to do with a worktree only this session used ("remove" even if work in it is lost, "keep"; default: removed when nothing would be lost). */
  deleteSession(sessionId: string, worktree?: "keep" | "remove"): Promise<void>;
  /** Adds archived sessions to `sessions` (the regular list leaves them out). */
  loadArchived(before?: number, beforeId?: string): Promise<void>;
  loadMoreSessions(): Promise<void>;
  /**
   * Adds the page of history before what the session shows (its view's
   * `startSeq` says whether there is any). Resolves false when it couldn't.
   */
  loadEarlier(sessionId: string): Promise<boolean>;
  /** Fetches the session's sub-agents (also kept in `subagents`). */
  loadTasks(sessionId: string): Promise<BackgroundTask[]>;
  loadTaskOutput(sessionId: string, taskId: string, before?: number): Promise<MethodResult<"sessions.taskOutput">>;
  stopTask(sessionId: string, taskId: string): Promise<void>;
  loadSubagents(sessionId: string): Promise<SubagentInfo[]>;
  /** Fetches the session's Antigravity Swarm Board snapshot (plus optional full post or scoped screenshot). */
  loadSwarm(
    sessionId: string,
    opts?: { afterSeq?: number; postSeq?: number; screenshotPath?: string },
  ): Promise<MethodResult<"sessions.swarm">>;
  /** Loads a sub-agent's conversation into `subagentViews` and keeps it live while the session is open. */
  openSubagent(sessionId: string, toolCallId: string): Promise<boolean>;
  closeSubagent(sessionId: string, toolCallId: string): void;
  /** The picture behind an image block that came as a `linkshell-event:` uri, as a data: URI. */
  loadImage(sessionId: string, uri: string): Promise<string>;
  /** Fetches the session's side conversations (also kept in `sides`). */
  loadSides(sessionId: string): Promise<SideChat[]>;
  /** Asks in a side conversation (a new one without `sideId`); the answer arrives in `sides`. */
  askSide(sessionId: string, text: string, sideId?: string): Promise<SideChat>;
  cancelSide(sessionId: string, sideId: string): Promise<void>;
  closeSide(sessionId: string, sideId: string): Promise<void>;
}

export type ClientStore = StoreApi<ClientState & ClientActions>;

/** Where a sub-agent's conversation is kept in `subagentViews`. */
export function subagentKey(sessionId: string, toolCallId: string): string {
  return `${sessionId}\n${toolCallId}`;
}

/** An independently opened agent is the root of its own view, even inside a workflow. */
function eventForSubagent(
  view: SessionView,
  call: string,
  event: SessionEvent,
  knownBatchTools?: ReadonlySet<string>,
): SessionEvent | undefined {
  const update = event.update as { parentToolCallId?: string; toolCallId?: string };
  if (update.toolCallId === call) return { ...event, update: { ...event.update, parentToolCallId: undefined } as SessionEvent["update"] };
  if (
    update.parentToolCallId &&
    (update.parentToolCallId === call ||
      knownBatchTools?.has(update.parentToolCallId) ||
      findTool(view, update.parentToolCallId))
  ) {
    return event;
  }
  return undefined;
}

export interface OutboxItem extends LocalMessagePosition {
  clientMessageId: string;
  sessionId: string;
  content: ContentBlock[];
  createdAt: number;
}

export interface ClientSnapshot {
  machine?: MachineInfo;
  sessions: SessionSummary[];
  sessionsNextBefore?: number;
  sessionsNextBeforeId?: string;
  projects: ProjectSummary[];
  /** Cached session timelines ordered oldest -> newest so LRU order survives restarts. */
  views: SessionView[];
  /** Older LRU slots left on disk until their session is opened. */
  deferredViewIds?: string[];
  savedAt: number;
}

export interface SnapshotStorage {
  loadHead?(key: string): ClientSnapshot | undefined;
  loadView?(key: string, sessionId: string): SessionView | undefined;
  load(key: string): ClientSnapshot | undefined | null | Promise<ClientSnapshot | undefined | null>;
  save(key: string, snapshot: ClientSnapshot): void;
  clear?(key: string): void;
}

export interface ClientStoreOptions {
  sessionPreferences?: SessionPreferencesStore;
  /** Persists unsent or failed messages across app restarts, keyed by computer (`outboxKey` or link URL). */
  outboxStorage?: {
    load(key: string): OutboxItem[] | Promise<OutboxItem[]>;
    save(key: string, items: OutboxItem[]): void;
    clear?(key: string): void;
  };
  /** Storage key passed to `outboxStorage` (defaults to `link.url` or `"default"`). */
  outboxKey?: string;
  /** Persists sessions, projects, machine capabilities, and recent timelines for 0ms cold starts. */
  snapshotStorage?: SnapshotStorage;
  /** Storage key passed to `snapshotStorage` (defaults to `outboxKey` or `link.url` or `"default"`). */
  snapshotKey?: string;
  /** Trailing debounce for live snapshot saves in ms (default 1500). */
  snapshotDebounceMs?: number;
  /** Generates client message ids; defaults to crypto.randomUUID when available. */
  newId?: () => string;
  /** The link was created with `lazyImages`: ask for history the same way. */
  lazyImages?: boolean;
  /** How many characters of pictures to keep in memory (default 24 MB). */
  imageCacheChars?: number;
  /** Skip reducing `live.*` notifications inside ClientStore when the host app owns a dedicated Live store. */
  disableLive?: boolean;
  /** Maximum number of closed session views to keep cached in memory (default 12). */
  maxClosedViews?: number;
  /** Coalescing window in ms for rapid live streaming chunks (default 16). */
  streamCoalesceMs?: number;
}

function defaultId(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Describes an error the way the UI should show it. */
function describeError(error: unknown): string {
  if (error instanceof RpcError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

function mergeCachedView(raw: SessionView, existing?: SessionView): SessionView {
  if (existing && existing.lastSeq > raw.lastSeq) return existing;
  let merged = sanitizeViewForSnapshot(raw);
  // An outbox restore can precede a deferred view read.
  for (const item of existing?.items ?? []) {
    if (item.kind === "user" && (item.pending || item.failed) && merged.index[item.id] === undefined) {
      merged = restoreLocalMessage(merged, item);
    }
  }
  return merged;
}

/** Strips unconfirmed/failed local user bubbles so `outboxStorage` stays their single source of truth. */
function sanitizeViewForSnapshot(view: SessionView): SessionView {
  const hasLocalUser = view.items.some(
    (item) => item.kind === "user" && Boolean(item.pending || item.failed),
  );
  if (!hasLocalUser) return view;
  const items = view.items.filter(
    (item) => !(item.kind === "user" && Boolean(item.pending || item.failed)),
  );
  const index: Record<string, number> = {};
  for (let i = 0; i < items.length; i += 1) index[items[i]!.id] = i;
  return { ...view, items, index };
}

export function createClientStore(link: HostLink, options: ClientStoreOptions = {}): ClientStore {
  const newId = options.newId ?? defaultId;
  const outboxKey = options.outboxKey ?? (link as { url?: string }).url ?? "default";
  const snapshotKey = options.snapshotKey ?? outboxKey;
  const snapshotDebounceMs = Math.max(50, options.snapshotDebounceMs ?? 1500);
  const streamCoalesceMs = Math.max(0, options.streamCoalesceMs ?? 16);
  const outboxPositions = new Map<string, LocalMessagePosition & { createdAt: number }>();
  const dismissedOutbox = new Set<string>();
  let suppressOutboxSave = false;
  let suppressSnapshotSave = false;
  let snapshotDirty = false;
  let snapshotSaveTimer: ReturnType<typeof setTimeout> | undefined;
  let pending: SessionEvent[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let lastFlushAt = 0;
  // A subscription's backlog can span many socket frames. Keep it off screen until its
  // response arrives; cached messages remain readable while this snapshot is assembled.
  const replaying = new Map<string, { events: SessionEvent[]; seqs: Map<number, number>; startSeq?: number }>();
  // Closed session views kept warm for quick switching, ordered oldest -> most recently closed.
  const closedViews = new Set<string>();
  const deferredViews = new Set<string>();
  const maxClosedViews = Math.max(0, options.maxClosedViews ?? 12);
  const earlierRequests = new Map<string, symbol>();
  const cancelEarlier = (sessionId: string) => {
    earlierRequests.delete(sessionId);
    store.setState((state) => {
      if (!state.loadingEarlier[sessionId]) return state;
      const loadingEarlier = { ...state.loadingEarlier };
      delete loadingEarlier[sessionId];
      return { loadingEarlier };
    });
  };
  const applyBatch = (state: ClientState, batch: SessionEvent[], window?: { sessionId: string; startSeq: number }) => {
    let views = state.views;
    if (window) {
      const current = views[window.sessionId];
      if (current) views = { ...views, [window.sessionId]: startWindow(current, window.startSeq) };
    }
    let subagentViews = state.subagentViews;
    let workflows = state.workflows;
    let tasks = state.tasks;
    let promptProgress = state.promptProgress;
    let outbox = state.outbox;
    const bySession = new Map<string, SessionEvent[]>();
    const hasSubagentViews = Object.keys(subagentViews).length > 0;
    const subagentEntries = hasSubagentViews ? Object.entries(subagentViews) : undefined;
    const bySubagent = hasSubagentViews ? new Map<string, SessionEvent[]>() : undefined;
    const batchSubagentTools = hasSubagentViews ? new Map<string, Set<string>>() : undefined;
    for (const event of batch) {
      const confirmedId =
        event.update.sessionUpdate === "user_message_chunk" && event.update.messageId?.startsWith("local-")
          ? event.update.messageId.slice("local-".length)
          : event.update.sessionUpdate === "ls_message" &&
              event.update.role === "user" &&
              event.update.messageId.startsWith("local-")
            ? event.update.messageId.slice("local-".length)
            : undefined;
      if (confirmedId && confirmedId in outbox) {
        outbox = { ...outbox };
        delete outbox[confirmedId];
        outboxPositions.delete(confirmedId);
        dismissedOutbox.add(confirmedId);
      }
      const records = tasks[event.sessionId] ?? {};
      const nextTasks = applyTaskEvent(records, event);
      if (nextTasks !== records) tasks = { ...tasks, [event.sessionId]: nextTasks };
      const runs = workflows[event.sessionId] ?? {};
      const nextRuns = applyWorkflowEvent(runs, event);
      if (nextRuns !== runs) workflows = { ...workflows, [event.sessionId]: nextRuns };
      let list = bySession.get(event.sessionId);
      if (!list) bySession.set(event.sessionId, (list = []));
      list.push(event);
      // A sub-agent opened on its own follows along too.
      if (loadingSubagents.size > 0 || subagentEntries) {
        const prefix = `${event.sessionId}\n`;
        // The parent's history may still be loading, so filter this buffer only
        // after we know which nested calls belong to that view.
        for (const [key, buffer] of loadingSubagents) if (key.startsWith(prefix)) buffer.push(event);
        if (subagentEntries) {
          for (const [key, current] of subagentEntries) {
            if (!key.startsWith(prefix)) continue;
            const own = eventForSubagent(current, key.slice(prefix.length), event, batchSubagentTools?.get(key));
            if (!own) continue;
            const toolCallId = (event.update as { toolCallId?: string }).toolCallId;
            if (toolCallId) {
              let known = batchSubagentTools!.get(key);
              if (!known) batchSubagentTools!.set(key, (known = new Set()));
              known.add(toolCallId);
            }
            let subList = bySubagent!.get(key);
            if (!subList) bySubagent!.set(key, (subList = []));
            subList.push(own);
          }
        }
      }
    }
    if (bySubagent) {
      for (const [key, subEvents] of bySubagent) {
        const current = subagentViews[key];
        if (!current) continue;
        const next = applyEvents(current, subEvents);
        if (next !== current) subagentViews = { ...subagentViews, [key]: next };
      }
    }
    for (const [sessionId, events] of bySession) {
      const progress = promptProgress[sessionId];
      if (progress && events.some(({ seq, update }) => seq > progress.afterSeq && !("parentToolCallId" in update && update.parentToolCallId) && (
        update.sessionUpdate === "ls_turn" || update.sessionUpdate === "ls_status" || update.sessionUpdate === "ls_error" || update.sessionUpdate === "ls_notice" ||
        (update.sessionUpdate === "ls_message" && update.role === "agent")
      ))) {
        promptProgress = { ...promptProgress };
        delete promptProgress[sessionId];
      }
      const current = views[sessionId];
      if (!current) continue;
      const next = applyEvents(current, events);
      if (next !== current) views = { ...views, [sessionId]: next };
    }
    return views === state.views && subagentViews === state.subagentViews && workflows === state.workflows && tasks === state.tasks && promptProgress === state.promptProgress && outbox === state.outbox
      ? state
      : { views, subagentViews, workflows, tasks, promptProgress, ...(outbox === state.outbox ? {} : { outbox }) };
  };
  const flushEvents = () => {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = undefined;
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    lastFlushAt = Date.now();
    store.setState((state) => applyBatch(state, batch));
  };

  // What this device's queued messages said, to edit one (the host's queue only lists text).
  const queuedContent = new Map<string, ContentBlock[]>();
  const rememberQueued = (clientMessageId: string, content: ContentBlock[]) => {
    queuedContent.set(clientMessageId, content);
    if (queuedContent.size > 50) queuedContent.delete(queuedContent.keys().next().value as string);
  };

  /** Removes outbox entries that the host's authoritative `summary.queue` already confirmed. */
  const clearQueuedOutbox = (
    outboxIn: ClientState["outbox"],
    viewsIn: ClientState["views"],
    summary: SessionSummary,
  ): { outbox: ClientState["outbox"]; views: ClientState["views"] } => {
    let outbox = outboxIn;
    let views = viewsIn;
    if (!summary.queue?.length) return { outbox, views };
    for (const entry of summary.queue) {
      const queuedId = entry.clientMessageId;
      const pendingEntry = outbox[queuedId];
      if (!pendingEntry || pendingEntry.sessionId !== summary.id) continue;
      if (outbox === outboxIn) outbox = { ...outboxIn };
      delete outbox[queuedId];
      outboxPositions.delete(queuedId);
      dismissedOutbox.add(queuedId);
      rememberQueued(queuedId, pendingEntry.content);
      const currentView = views[summary.id];
      if (currentView && currentView.index[`local-${queuedId}`] !== undefined) {
        const nextView = removeItem(currentView, `local-${queuedId}`);
        if (nextView !== currentView) views = { ...views, [summary.id]: nextView };
      }
    }
    return { outbox, views };
  };

  /**
   * A session's subscription was answered: the host sends the whole backlog
   * first, so apply it, then the session can show.
   */
  const subscribed = (summary: SessionSummary, restored = false) => {
    const sessionId = summary.id;
    if (!store.getState().open[sessionId] || store.getState().status !== "online") return;
    flushEvents();
    const replay = replaying.get(sessionId);
    replaying.delete(sessionId);
    store.setState((state) => {
      const snapshot = applyBatch(state, replay?.events ?? [], replay?.startSeq === undefined ? undefined : { sessionId, startSeq: replay.startSeq });
      const baseViews = "views" in snapshot ? snapshot.views : state.views;
      const baseOutbox = "outbox" in snapshot && snapshot.outbox ? snapshot.outbox : state.outbox;
      const cleared = clearQueuedOutbox(baseOutbox, baseViews, summary);
      let promptProgress = snapshot.promptProgress;
      // After reconnecting, an authoritative snapshot replaces any old local wait.
      if (restored && promptProgress[sessionId]?.phase !== "sending") {
        promptProgress = { ...promptProgress };
        delete promptProgress[sessionId];
      }
      return {
        ...snapshot,
        ...(cleared.views === baseViews ? {} : { views: cleared.views }),
        ...(cleared.outbox === baseOutbox ? {} : { outbox: cleared.outbox }),
        promptProgress,
        sessions: { ...state.sessions, [sessionId]: summary },
        ready: { ...state.ready, [sessionId]: true },
      };
    });
    void store.getState().loadTasks(sessionId).catch(() => {});
  };

  const updatePromptProgress = (sessionId: string, update: (current: PromptProgress | undefined) => PromptProgress | undefined) => {
    store.setState((state) => {
      const current = state.promptProgress[sessionId];
      const next = update(current);
      if (next === current) return state;
      const promptProgress = { ...state.promptProgress };
      if (next) promptProgress[sessionId] = next;
      else delete promptProgress[sessionId];
      return { promptProgress };
    });
  };

  // Sub-agent conversations being fetched: live events that arrive meanwhile are applied after.
  const loadingSubagents = new Map<string, SessionEvent[]>();

  // Pictures already fetched, most recently used last.
  const images = new Map<string, Promise<string>>();
  const imageSizes = new Map<string, number>();
  let imageChars = 0;
  const forgetImage = (key: string) => {
    images.delete(key);
    imageChars -= imageSizes.get(key) ?? 0;
    imageSizes.delete(key);
  };
  const clearAllImages = () => {
    images.clear();
    imageSizes.clear();
    imageChars = 0;
  };
  const forgetSessionImages = (sessionId: string) => {
    const prefix = `${sessionId} `;
    for (const key of [...images.keys()]) {
      if (key.startsWith(prefix)) forgetImage(key);
    }
  };

  /** A deleted session: gone from every list and view. */
  function forget(sessionId: string): void {
    replaying.delete(sessionId);
    closedViews.delete(sessionId);
    deferredViews.delete(sessionId);
    earlierRequests.delete(sessionId);
    forgetSessionImages(sessionId);
    store.setState((state) => {
      const without = <T,>(record: Record<string, T>) => {
        if (!(sessionId in record)) return record;
        const next = { ...record };
        delete next[sessionId];
        return next;
      };
      let outbox = state.outbox;
      for (const [id, entry] of Object.entries(state.outbox)) {
        if (entry.sessionId !== sessionId) continue;
        if (outbox === state.outbox) outbox = { ...state.outbox };
        delete outbox[id];
        outboxPositions.delete(id);
        dismissedOutbox.add(id);
      }
      return {
        sessions: without(state.sessions),
        notices: without(state.notices),
        views: without(state.views),
        open: without(state.open),
        ready: without(state.ready),
        loadingEarlier: without(state.loadingEarlier),
        queueing: without(state.queueing),
        promptProgress: without(state.promptProgress),
        ...(state.externalLockRejections && sessionId in state.externalLockRejections
          ? { externalLockRejections: without(state.externalLockRejections) }
          : {}),
        subagents: without(state.subagents),
        sides: without(state.sides),
        workflows: without(state.workflows),
        tasks: without(state.tasks),
        outbox,
        subagentViews: Object.fromEntries(Object.entries(state.subagentViews).filter(([key]) => !key.startsWith(`${sessionId}\n`))),
      };
    });
  }

  /** A side conversation as the host last said it is; an older copy (a notification overtaken by an answer) doesn't replace a newer one. */
  function putSide(sessionId: string, side: SideChat): void {
    store.setState((state) => {
      const list = state.sides[sessionId] ?? [];
      const index = list.findIndex((entry) => entry.sideId === side.sideId);
      const current = index >= 0 ? list[index] : undefined;
      if (current && current.revision > side.revision) return state;
      const next = index >= 0 ? list.map((entry, at) => (at === index ? side : entry)) : [...list, side];
      return { sides: { ...state.sides, [sessionId]: next } };
    });
  }

  function dropSide(sessionId: string, sideId: string): void {
    store.setState((state) => {
      const list = state.sides[sessionId];
      if (!list?.some((entry) => entry.sideId === sideId)) return state;
      return { sides: { ...state.sides, [sessionId]: list.filter((entry) => entry.sideId !== sideId) } };
    });
  }

  const resolvedInteractions = new Set<string>();
  let flushSnapshotNow = () => {};
  let refreshInternal: (skipMachineInfo?: boolean) => Promise<void> = async () => {};
  const store = createStore<ClientState & ClientActions>()((set, get) => {
    const updateView = (sessionId: string, fn: (view: SessionView) => SessionView) =>
      set((state) => {
        const current = state.views[sessionId] ?? emptyView(sessionId);
        const next = fn(current);
        return next === current ? state : { views: { ...state.views, [sessionId]: next } };
      });

    const expireRequest = (sessionId: string, requestId: string, error: unknown) => {
      if (!(error instanceof RpcError && error.appCode === "not_found")) throw error;
      // The host no longer has this exact request. Never approve or dismiss its successor.
      updateView(sessionId, view => ({ ...view, permissions: view.permissions.filter(p => p.requestId !== requestId) }));
    };

    const isExternallyLockedMultiClient = (sessionId: string): boolean => {
      const state = get();
      const session = state.sessions[sessionId];
      if (!session) return false;
      const agentInfo = state.machine?.agents.find((entry) => entry.id === session.agent);
      const isMultiClient = agentInfo?.tier === "multi_client" || (!agentInfo?.tier && session.agent === "codex");
      if (!isMultiClient) return false;
      const driver = state.views[sessionId]?.driver ?? session.driver;
      return driver === "desktop";
    };

    const deliver = async (
      clientMessageId: string,
      now = false,
      steer = false,
      deliverOptions?: { confirmBeforeShow?: boolean; onExternalLock?: (reason?: string) => void },
    ) => {
      const pending = get().outbox[clientMessageId];
      if (!pending) return "failed" as const;
      flushEvents();
      const confirmBeforeShow = Boolean(deliverOptions?.confirmBeforeShow);
      const session = get().sessions[pending.sessionId];
      if (!confirmBeforeShow && session?.state !== "running" && session?.state !== "waiting" && !get().queueing[pending.sessionId]?.some((entry) => entry.clientMessageId === clientMessageId)) {
        updatePromptProgress(pending.sessionId, () => ({ clientMessageId, phase: "sending", afterSeq: get().views[pending.sessionId]?.lastSeq ?? 0 }));
      }
      const finish = (phase?: PromptProgress["phase"]) => updatePromptProgress(pending.sessionId, (current) =>
        current?.clientMessageId === clientMessageId ? (phase ? { ...current, phase } : undefined) : current);
      try {
        const result = await link.call("sessions.prompt", {
          sessionId: pending.sessionId,
          clientMessageId,
          content: pending.content,
          whenBusy: steer ? "steer" : now ? undefined : "queue",
        });
        // A fast turn may already have finished before the RPC response arrives.
        flushEvents();
        const accepted = result.delivery === "started" || result.delivery === "steered" || result.delivery === "duplicate";
        if (confirmBeforeShow && (result.delivery === "started" || result.delivery === "steered")) {
          updatePromptProgress(pending.sessionId, () => ({ clientMessageId, phase: "starting", afterSeq: get().views[pending.sessionId]?.lastSeq ?? 0 }));
        } else {
          finish(result.delivery === "started" || result.delivery === "steered" ? "starting" : undefined);
        }
        if (accepted) {
          const { createdAt = Date.now() } = outboxPositions.get(clientMessageId) ?? {};
          updateView(pending.sessionId, (view) =>
            confirmBeforeShow && view.index[`local-${clientMessageId}`] === undefined
              ? addOptimisticMessage(view, clientMessageId, pending.content, createdAt, true)
              : markMessageAccepted(view, clientMessageId),
          );
        }
        if (result.delivery === "queued") rememberQueued(clientMessageId, pending.content);
        dismissedOutbox.add(clientMessageId);
        outboxPositions.delete(clientMessageId);
        set((state) => {
          const hasOutbox = clientMessageId in state.outbox;
          const hasRejection = Boolean(state.externalLockRejections && pending.sessionId in state.externalLockRejections);
          if (!hasOutbox && !hasRejection) return state;
          const next: Partial<ClientState> = {};
          if (hasOutbox) {
            const outbox = { ...state.outbox };
            delete outbox[clientMessageId];
            next.outbox = outbox;
          }
          if (hasRejection) {
            const externalLockRejections = { ...state.externalLockRejections };
            delete externalLockRejections[pending.sessionId];
            next.externalLockRejections = externalLockRejections;
          }
          return next;
        });
        return result.delivery;
      } catch (error) {
        flushEvents();
        finish();
        if (!(clientMessageId in get().outbox)) {
          if (get().sessions[pending.sessionId]?.queue?.some((entry) => entry.clientMessageId === clientMessageId)) return "queued" as const;
          const view = get().views[pending.sessionId];
          const idx = view?.index[`local-${clientMessageId}`];
          const item = idx === undefined ? undefined : view?.items[idx];
          if (item?.kind === "user" && !item.failed) return "duplicate" as const;
          return "failed" as const;
        }
        const reason = error instanceof Error ? error.message.trim().slice(0, 320) : undefined;
        const code = extractRpcErrorCode(error).appCode;
        // When an external desktop app holds the writer lock on a multi-client session (Codex),
        // discard any optimistic/outbox state so the timeline stays clean and the composer can
        // degrade cleanly to manual Recheck / Fork without leaving a red ghost bubble.
        if (code === "busy" && isExternallyLockedMultiClient(pending.sessionId)) {
          dismissedOutbox.add(clientMessageId);
          outboxPositions.delete(clientMessageId);
          updateView(pending.sessionId, (view) => removeItem(view, `local-${clientMessageId}`));
          set((state) => {
            const outbox = { ...state.outbox };
            delete outbox[clientMessageId];
            const rest = (state.queueing[pending.sessionId] ?? []).filter((entry) => entry.clientMessageId !== clientMessageId);
            const queueing = { ...state.queueing };
            if (rest.length > 0) queueing[pending.sessionId] = rest;
            else delete queueing[pending.sessionId];
            return {
              outbox,
              queueing,
              externalLockRejections: {
                ...state.externalLockRejections,
                [pending.sessionId]: { clientMessageId, ...(reason ? { reason } : {}) },
              },
            };
          });
          deliverOptions?.onExternalLock?.(reason);
          return "failed" as const;
        }
        // A failed enqueue may not have an optimistic bubble yet.
        const { createdAt = Date.now(), ...position } = outboxPositions.get(clientMessageId) ?? {};
        updateView(pending.sessionId, (view) => markMessageFailed(restoreLocalMessage(view, {
          kind: "user", id: `local-${clientMessageId}`, blocks: pending.content, ts: createdAt, pending: true, ...position,
        }), clientMessageId, reason, code));
        return "failed" as const;
      }
    };

    return {
      status: link.status,
      sessions: {},
      notices: {},
      interactions: {},
      sessionsLoaded: false,
      sessionsSynced: false,
      projects: [],
      views: {},
      open: {},
      ready: {},
      loadingEarlier: {},
      subagents: {},
      workflows: {},
      tasks: {},
      subagentViews: {},
      outbox: {},
      queueing: {},
      promptProgress: {},
      externalLockRejections: {},
      sides: {},
      live: emptyLiveState(),

      connect() {
        link.start();
      },

      disconnect() {
        flushSnapshotNow();
        link.stop();
      },

      flushSnapshot() {
        flushSnapshotNow();
      },

      unlock(password) {
        return link.unlock(password);
      },
      dismissNotice(sessionId, id) { set((state) => ({ notices: { ...state.notices, [sessionId]: (state.notices[sessionId] ?? []).filter((notice) => notice.id !== id) } })); },

      refresh() {
        return refreshInternal(false);
      },

      openSession(sessionId) {
        if (get().open[sessionId]) return;
        closedViews.delete(sessionId);
        let view = get().views[sessionId];
        if (deferredViews.delete(sessionId) && get().status !== "locked") {
          try {
            const cached = options.snapshotStorage?.loadView?.(snapshotKey, sessionId);
            if (cached?.sessionId === sessionId) view = mergeCachedView(cached, view);
          } catch {
            // A damaged slot must not stop the host subscription.
          }
        }
        set((state) => ({
          open: { ...state.open, [sessionId]: true },
          views: view && view === state.views[sessionId] ? state.views : { ...state.views, [sessionId]: view ?? emptyView(sessionId) },
        }));
        void link.subscribe(sessionId, () => get().views[sessionId]?.lastSeq ?? 0).then((summary) => {
          if (summary) subscribed(summary);
        });
      },

      closeSession(sessionId) {
        if (!get().open[sessionId]) return;
        flushEvents();
        replaying.delete(sessionId);
        cancelEarlier(sessionId);
        link.unsubscribe(sessionId);
        closedViews.delete(sessionId);
        closedViews.add(sessionId);
        set((state) => {
          const open = { ...state.open };
          delete open[sessionId];
          const ready = { ...state.ready };
          delete ready[sessionId];
          let views = state.views;
          if (closedViews.size > maxClosedViews) {
            const outboxSessions = new Set(Object.values(state.outbox).map((entry) => entry.sessionId));
            for (const candidate of [...closedViews]) {
              if (closedViews.size <= maxClosedViews) break;
              if (open[candidate] || outboxSessions.has(candidate) || state.promptProgress[candidate]) continue;
              closedViews.delete(candidate);
              deferredViews.delete(candidate);
              if (candidate in views) {
                if (views === state.views) views = { ...state.views };
                delete views[candidate];
              }
            }
          }
          return views === state.views ? { open, ready } : { open, ready, views };
        });
      },

      async send(sessionId, content, sendOptions) {
        const clientMessageId = sendOptions?.clientMessageId || newId();
        const session = get().sessions[sessionId];
        const confirmBeforeShow = Boolean(sendOptions?.confirmBeforeShow);
        // A turn is running (or messages already wait): this one is headed for the
        // queue, so that is where it shows from the start, not as a sent message first.
        const queues = !confirmBeforeShow && !sendOptions?.steer && !sendOptions?.now && (session?.state === "running" || session?.state === "waiting" || (session?.queue?.length ?? 0) > 0);
        dismissedOutbox.delete(clientMessageId);
        const createdAt = Date.now();
        outboxPositions.set(clientMessageId, { createdAt, ...localMessagePosition(get().views[sessionId]) });
        set((state) => ({ outbox: { ...state.outbox, [clientMessageId]: { sessionId, content } } }));
        if (queues) {
          const attachments = content.filter((block) => block.type !== "text").length;
          const entry: QueueEntry = {
            clientMessageId,
            text: content.map((block) => (block.type === "text" ? block.text : "")).join("").trim(),
            images: content.filter((block) => block.type === "image").length,
            ...(attachments > 0 ? { attachments } : {}),
            pending: true,
          };
          set((state) => ({ queueing: { ...state.queueing, [sessionId]: [...(state.queueing[sessionId] ?? []), entry] } }));
        } else if (!confirmBeforeShow) {
          updateView(sessionId, (view) => addOptimisticMessage(view, clientMessageId, content, createdAt));
        }
        const delivery = await deliver(clientMessageId, sendOptions?.now || sendOptions?.steer, sendOptions?.steer, {
          confirmBeforeShow,
          onExternalLock: sendOptions?.onExternalLock,
        });
        if (!queues) {
          // Waiting in the host's queue after all: it shows there (summary.queue)
          // until its turn starts, when the agent's echo puts it in the timeline.
          if (delivery === "queued") updateView(sessionId, (view) => removeItem(view, `local-${clientMessageId}`));
          return delivery;
        }
        // (The host announces its queue before it answers, so the message is in `summary.queue` by now.)
        set((state) => {
          const rest = (state.queueing[sessionId] ?? []).filter((entry) => entry.clientMessageId !== clientMessageId);
          const queueing = { ...state.queueing };
          if (rest.length > 0) queueing[sessionId] = rest;
          else delete queueing[sessionId];
          return { queueing };
        });
        // The turn ended meanwhile and it went straight out, or it didn't go at all: a message like any other.
        if (delivery === "started" || delivery === "steered" || delivery === "duplicate" || (delivery === "failed" && clientMessageId in get().outbox)) {
          updateView(sessionId, (view) => (view.index[`local-${clientMessageId}`] === undefined ? addOptimisticMessage(view, clientMessageId, content, Date.now(), delivery !== "failed") : view));
          if (delivery === "failed") updateView(sessionId, (view) => markMessageFailed(view, clientMessageId));
        }
        return delivery;
      },

      async retry(clientMessageId) {
        const pending = get().outbox[clientMessageId];
        if (!pending) return;
        // Only an explicit retry is a new send attempt. Keep the idempotency key, not the old slot.
        const createdAt = Date.now();
        set((state) => {
          const old = state.views[pending.sessionId] ?? emptyView(pending.sessionId);
          const base = removeItem(old, `local-${clientMessageId}`);
          outboxPositions.set(clientMessageId, { createdAt, ...localMessagePosition(base) });
          return { outbox: { ...state.outbox }, views: { ...state.views,
            [pending.sessionId]: addOptimisticMessage(base, clientMessageId, pending.content, createdAt),
          } };
        });
        const delivery = await deliver(clientMessageId);
        // If the retried prompt queued behind an active turn, drop the optimistic timeline bubble
        // so it shows only in `summary.queue` instead of sticking around as a ghost `pending` bubble.
        if (delivery === "queued") {
          updateView(pending.sessionId, (view) => removeItem(view, `local-${clientMessageId}`));
        }
      },

      discard(clientMessageId) {
        const pending = get().outbox[clientMessageId];
        if (!pending) return;
        dismissedOutbox.add(clientMessageId);
        outboxPositions.delete(clientMessageId);
        updateView(pending.sessionId, (view) => removeItem(view, `local-${clientMessageId}`));
        set((state) => {
          const outbox = { ...state.outbox };
          delete outbox[clientMessageId];
          return { outbox };
        });
      },

      async respond(sessionId, requestId, optionId) {
        await link.call("sessions.permission", { sessionId, requestId, optionId }).catch(error => expireRequest(sessionId, requestId, error));
      },

      async answer(sessionId, requestId, answers) {
        await link.call("sessions.answer", { sessionId, requestId, answers }).catch(error => expireRequest(sessionId, requestId, error));
      },

      async answerAsync(sessionId, question, answer) {
        const refresh = async () => {
          const { session } = await link.call("sessions.get", { sessionId });
          if (!session) throw new Error("会话已不存在");
          if (session.asyncQuestions && !session.asyncQuestions.some(q => q.id === question.id)) {
            set(state => {
              const current = state.sessions[sessionId];
              return current ? { sessions: { ...state.sessions, [sessionId]: { ...current, asyncQuestions: current.asyncQuestions?.filter(q => q.id !== question.id) } } } : state;
            });
            return false;
          }
          return true;
        };
        if (!(await refresh())) return;
        const clientMessageId = newId();
        const result = await link.call("sessions.prompt", {
          sessionId, clientMessageId,
          content: [{ type: "text", text: asyncQuestionReply([{ question, answer }]) }],
        }, 30_000).catch(async (error: unknown) => {
          if (error instanceof RpcError && error.appCode === "question_resolved") {
            set(state => { const current = state.sessions[sessionId]; return current ? { sessions: { ...state.sessions, [sessionId]: { ...current, asyncQuestions: current.asyncQuestions?.filter(q => q.id !== question.id) } } } : state; });
            return { delivery: "duplicate" as const };
          }
          throw error;
        });
        // Older hosts enqueue desktop-owned turns. Use their existing immediate-send path.
        if (result.delivery === "queued") {
          try {
            await link.call("sessions.sendQueued", { sessionId, clientMessageId }, 30_000);
          } catch (error) {
            await link.call("sessions.unqueue", { sessionId, clientMessageId }).catch(() => {});
            throw error;
          }
        }
      },

      async cancel(sessionId) {
        await link.call("sessions.cancel", { sessionId });
      },

      async takeover(sessionId) {
        await link.call("sessions.takeover", { sessionId }, 60_000);
        set((state) => {
          if (!state.externalLockRejections || !(sessionId in state.externalLockRejections)) return state;
          const externalLockRejections = { ...state.externalLockRejections };
          delete externalLockRejections[sessionId];
          return { externalLockRejections };
        });
      },

      async release(sessionId) {
        await link.call("sessions.release", { sessionId });
      },

      async setConfig(sessionId, optionId, value) {
        const state = get();
        const session = state.sessions[sessionId];
        const option = state.views[sessionId]?.config.find((entry) => entry.id === optionId);
        await link.call("sessions.setConfig", { sessionId, optionId, value });
        if (session && option && ["model", "effort", "mode"].includes(option.category ?? "")) {
          options.sessionPreferences?.remember(state.machine?.machineId, session.agent,
            option.category === "model" ? { model: value } : { config: { [optionId]: value } });
        }
      },

      async unqueue(sessionId, clientMessageId) {
        const { removed } = await link.call("sessions.unqueue", { sessionId, clientMessageId });
        if (removed) queuedContent.delete(clientMessageId);
        return removed;
      },

      async takeQueued(sessionId, clientMessageId) {
        const entry = get().sessions[sessionId]?.queue?.find((queued) => queued.clientMessageId === clientMessageId);
        const { removed, content: serverContent } = await link.call("sessions.unqueue", { sessionId, clientMessageId });
        if (!removed) return undefined;
        // Prefer full host-stored blocks (protocol v5+) so cross-device / post-restart edits
        // keep every attachment; fall back to local cache or text summary for older hosts.
        const content =
          serverContent?.length
            ? serverContent
            : queuedContent.get(clientMessageId) ?? (entry?.text ? [{ type: "text" as const, text: entry.text }] : []);
        queuedContent.delete(clientMessageId);
        return content;
      },

      async sendQueuedNow(sessionId, clientMessageId) {
        const queue = get().sessions[sessionId]?.queue ?? [];
        const entry = clientMessageId ? queue.find((queued) => queued.clientMessageId === clientMessageId) : queue[0];
        const content = entry && (queuedContent.get(entry.clientMessageId) ?? (entry.text ? [{ type: "text" as const, text: entry.text }] : []));
        await link.call("sessions.sendQueued", { sessionId, clientMessageId }, 30_000);
        if (entry && content?.length) {
          // Out of the queue and with the agent: it shows as said at once. The agent's own
          // copy, which replaces it, can be a while (it is recorded when the agent takes it up).
          const id = entry.clientMessageId;
          const stillQueued = get().sessions[sessionId]?.queue?.some((queued) => queued.clientMessageId === id);
          if (!stillQueued) {
            updateView(sessionId, (view) => (view.index[`local-${id}`] === undefined ? addOptimisticMessage(view, id, content, Date.now(), true) : view));
          }
        }
      },

      async reorderQueue(sessionId, clientMessageIds) {
        await link.call("sessions.reorderQueue", { sessionId, clientMessageIds });
      },

      async archive(sessionId, archived) {
        const { session } = await link.call("sessions.archive", { sessionId, archived });
        set((state) => ({ sessions: { ...state.sessions, [session.id]: session } }));
      },

      async rename(sessionId, title) {
        const { session } = await link.call("sessions.rename", { sessionId, title });
        set((state) => ({ sessions: { ...state.sessions, [session.id]: session } }));
      },

      async deleteSession(sessionId, worktree) {
        await link.call("sessions.delete", { sessionId, worktree }, 60_000);
        forget(sessionId);
      },

      async forkSession(sessionId, forkOptions) {
        const { session } = await link.call("sessions.fork", { sessionId, itemId: forkOptions?.itemId, worktree: forkOptions?.worktree }, 90_000);
        set((state) => ({ sessions: { ...state.sessions, [session.id]: session } }));
        get().openSession(session.id);
        return session;
      },

      async gitInfo(path) {
        return (await link.call("git.info", { path })).git;
      },

      async listWorktrees() {
        return (await link.call("worktrees.list", {})).worktrees;
      },

      async removeWorktree(path, force) {
        await link.call("worktrees.remove", { path, force }, 60_000);
      },

      async loadMoreSessions() {
        const { sessionsNextBefore: before, sessionsNextBeforeId: beforeId } = get();
        if (before === undefined) return;
        const list = await link.call("sessions.list", {
          limit: 200,
          before,
          ...(beforeId !== undefined ? { beforeId } : {}),
        });
        set((state) => {
          const sessions = { ...state.sessions };
          for (const session of list.sessions) {
            if (!sessions[session.id] || sessions[session.id]!.updatedAt <= session.updatedAt)
              sessions[session.id] = session;
          }
          return { sessions, sessionsNextBefore: list.nextBefore, sessionsNextBeforeId: list.nextBeforeId };
        });
      },

      async loadArchived(before, beforeId) {
        const resolvedBeforeId =
          beforeId ?? (before !== undefined && before === get().archivedNextBefore ? get().archivedNextBeforeId : undefined);
        const list = await link.call("sessions.list", {
          limit: 200,
          includeArchived: true,
          before,
          ...(resolvedBeforeId !== undefined ? { beforeId: resolvedBeforeId } : {}),
        });
        set((state) => {
          const sessions = { ...state.sessions };
          for (const session of list.sessions) {
            if (!sessions[session.id] || sessions[session.id]!.updatedAt <= session.updatedAt)
              sessions[session.id] = session;
          }
          return { sessions, archivedNextBefore: list.nextBefore, archivedNextBeforeId: list.nextBeforeId };
        });
      },

      async loadEarlier(sessionId) {
        const from = get().views[sessionId]?.startSeq ?? 0;
        if (!get().ready[sessionId] || from === 0 || get().loadingEarlier[sessionId]) return false;
        const request = Symbol();
        earlierRequests.set(sessionId, request);
        set((state) => ({ loadingEarlier: { ...state.loadingEarlier, [sessionId]: true } }));
        try {
          const page = await link.call("sessions.history", { sessionId, beforeSeq: from + 1, lazyImages: options.lazyImages, supportsRetract: true });
          if (earlierRequests.get(sessionId) !== request) return false;
          flushEvents();
          // The view may have started over meanwhile (a reconnect after a long absence).
          if (!get().ready[sessionId] || get().views[sessionId]?.startSeq !== from) return false;
          updateView(sessionId, (view) => prependEvents(view, page.events, page.startSeq));
          return true;
        } catch {
          return false;
        } finally {
          // A late response must not clear the new reader's loading indicator.
          if (earlierRequests.get(sessionId) === request) cancelEarlier(sessionId);
        }
      },

      async loadTasks(sessionId) {
        const { tasks } = await link.call("sessions.tasks", { sessionId });
        flushEvents();
        set((state) => ({ tasks: { ...state.tasks, [sessionId]: mergeTaskList(state.tasks[sessionId] ?? {}, tasks) } }));
        return tasks;
      },
      loadTaskOutput: (sessionId, taskId, before) => link.call("sessions.taskOutput", { sessionId, taskId, before }),
      async stopTask(sessionId, taskId) {
        await link.call("sessions.stopTask", { sessionId, taskId });
        await get().loadTasks(sessionId);
      },
      async loadSubagents(sessionId) {
        const { subagents } = await link.call("sessions.subagents", { sessionId });
        flushEvents();
        set((state) => ({
          subagents: { ...state.subagents, [sessionId]: subagents },
          workflows: { ...state.workflows, [sessionId]: mergeWorkflowList(state.workflows[sessionId] ?? {}, subagents) },
        }));
        return subagents;
      },

      loadSwarm(sessionId, swarmOptions) {
        return link.call("sessions.swarm", { sessionId, ...swarmOptions });
      },

      async openSubagent(sessionId, toolCallId) {
        const key = subagentKey(sessionId, toolCallId);
        if (loadingSubagents.has(key)) return false;
        const meanwhile: SessionEvent[] = [];
        loadingSubagents.set(key, meanwhile);
        try {
          const { events } = await link.call("sessions.subagent", { sessionId, toolCallId, lazyImages: options.lazyImages, supportsRetract: true }, 30_000);
          flushEvents();
          const knownTools = new Set<string>([toolCallId]);
          const ownEvents: SessionEvent[] = [];
          for (const event of [...events, ...meanwhile]) {
            const update = event.update as { parentToolCallId?: string; toolCallId?: string };
            if (update.toolCallId === toolCallId) {
              ownEvents.push({
                ...event,
                update: { ...event.update, parentToolCallId: undefined } as SessionEvent["update"],
              });
              continue;
            }
            if (update.parentToolCallId && knownTools.has(update.parentToolCallId)) {
              if (update.toolCallId) knownTools.add(update.toolCallId);
              ownEvents.push(event);
            }
          }
          const view = ownEvents.length > 0 ? applyEvents(emptyView(sessionId), ownEvents) : emptyView(sessionId);
          set((state) => ({ subagentViews: { ...state.subagentViews, [key]: view } }));
          return true;
        } catch {
          return false;
        } finally {
          loadingSubagents.delete(key);
        }
      },

      closeSubagent(sessionId, toolCallId) {
        const key = subagentKey(sessionId, toolCallId);
        if (!(key in get().subagentViews)) return;
        set((state) => {
          const subagentViews = { ...state.subagentViews };
          delete subagentViews[key];
          return { subagentViews };
        });
      },

      loadImage(sessionId, uri) {
        const key = `${sessionId} ${uri}`;
        const cached = images.get(key);
        if (cached) {
          images.delete(key);
          images.set(key, cached);
          return cached;
        }
        const loading = link.call("sessions.image", { sessionId, uri }).then(
          (image) => {
            const dataUri = `data:${image.mimeType};base64,${image.data}`;
            // Ignore completions after eviction or lock. Mobile owns a shared
            // LRU across computers and needs only in-flight deduplication here.
            if (images.get(key) !== loading) return dataUri;
            if (options.imageCacheChars === 0) {
              images.delete(key);
              return dataUri;
            }
            imageSizes.set(key, dataUri.length);
            imageChars += dataUri.length;
            const limit = options.imageCacheChars ?? 24 * 1024 * 1024;
            for (const oldest of images.keys()) {
              if (imageChars <= limit || oldest === key) break;
              forgetImage(oldest);
            }
            return dataUri;
          },
          (error: unknown) => {
            if (images.get(key) === loading) forgetImage(key);
            throw error;
          },
        );
        images.set(key, loading);
        return loading;
      },

      async loadSides(sessionId) {
        const { sides } = await link.call("sessions.sides", { sessionId });
        set((state) => ({ sides: { ...state.sides, [sessionId]: sides } }));
        return sides;
      },

      async askSide(sessionId, text, sideId) {
        const { side } = await link.call("sessions.side", { sessionId, sideId, text }, 30_000);
        putSide(sessionId, side);
        return side;
      },

      async cancelSide(sessionId, sideId) {
        await link.call("sessions.sideCancel", { sessionId, sideId });
      },

      async closeSide(sessionId, sideId) {
        await link.call("sessions.sideClose", { sessionId, sideId });
        dropSide(sessionId, sideId);
      },

      async agentModels(agent, cwd, model, refresh) {
        try {
          const params = {
            agent,
            cwd,
            ...(model ? { model } : {}),
            ...(refresh ? { refresh: true } : {}),
          };
          return refresh
            ? await link.call("agents.models", params, 35_000)
            : await link.call("agents.models", params);
        } catch (error) {
          // Only an older host is a missing feature. Connection or agent errors need a visible retry.
          if (error instanceof RpcError && (error.code === RPC_METHOD_NOT_FOUND || error.appCode === "host_outdated")) return { models: [] };
          throw error;
        }
      },

      async createSession(input) {
        const machineId = get().machine?.machineId;
        const chosen = await resolveSessionPreferences(input, options.sessionPreferences?.read(machineId).agents[input.agent],
          (model) => get().agentModels(input.agent, input.cwd, model));
        const hasPrompt = Boolean(input.prompt && input.prompt.length > 0);
        const clientMessageId = hasPrompt ? (input.clientMessageId || newId()) : undefined;
        const requestId = input.requestId || (clientMessageId ? `create-${clientMessageId}` : newId());
        const { session } = await link.call(
          "sessions.create",
          {
            agent: input.agent,
            cwd: input.cwd,
            worktree: input.worktree,
            requestId,
            model: chosen.model,
            ...(chosen.config ? { config: chosen.config } : {}),
            ...(hasPrompt ? { prompt: input.prompt, clientMessageId } : {}),
          },
          60_000,
        );
        options.sessionPreferences?.remember(machineId, input.agent, {
          ...(chosen.model ? { model: chosen.model } : {}),
          config: chosen.config,
          ...(chosen.configEpoch ? { configEpoch: chosen.configEpoch } : {}),
        });
        set((state) => ({
          sessions: { ...state.sessions, [session.id]: session },
          ...(hasPrompt && clientMessageId
            ? {
                views: {
                  ...state.views,
                  [session.id]: addOptimisticMessage(state.views[session.id] ?? emptyView(session.id), clientMessageId, input.prompt!, Date.now(), true),
                },
                ...(session.state === "idle"
                  ? { promptProgress: { ...state.promptProgress, [session.id]: { clientMessageId, phase: "starting" as const, afterSeq: 0 } } }
                  : {}),
              }
            : {}),
        }));
        get().openSession(session.id);
        return session;
      },

      async liveCapabilities() {
        const result = await link.call("live.capabilities", {});
        set((state) => ({ live: reduceLiveCapabilities(state.live, result) }));
        if (result.supported) {
          void get().liveMemoryGet().catch(() => undefined);
        }
        return result;
      },

      async liveStart(params = {}) {
        const result = await link.call("live.start", params, 30_000);
        set((state) => ({ live: reduceLiveStarted(state.live, result) }));
        if (!get().live.memory) {
          void get().liveMemoryGet().catch(() => undefined);
        }
        return result;
      },

      async liveStop(liveId) {
        const targetId = liveId ?? get().live.liveId;
        set((state) => ({ live: resetLiveSession(state.live) }));
        if (!targetId) return;
        await link.call("live.stop", { liveId: targetId });
      },

      async liveSetMode(mode, liveId) {
        const targetId = liveId ?? get().live.liveId;
        if (!targetId) throw RpcError.app("not_found", "当前没有运行中的 Live 会话");
        const result = await link.call("live.mode", { liveId: targetId, mode });
        set((state) => ({
          live: state.live.liveId === targetId
            ? { ...state.live, mode: result.mode, state: result.state }
            : state.live,
        }));
        return result;
      },

      async liveSteer(text, liveId) {
        const targetId = liveId ?? get().live.liveId;
        if (!targetId) throw RpcError.app("not_found", "当前没有运行中的 Live 会话");
        await link.call("live.steer", { liveId: targetId, text });
      },

      async liveBargeIn(reason, liveId) {
        const targetId = liveId ?? get().live.liveId;
        set((state) => ({ live: applyOptimisticBargeIn(state.live, reason) }));
        if (!targetId) return get().live.epoch;
        const result = await link.call("live.bargeIn", { liveId: targetId, reason });
        set((state) => ({
          live: state.live.liveId === targetId
            ? { ...state.live, epoch: Math.max(state.live.epoch, result.epoch) }
            : state.live,
        }));
        return result.epoch;
      },

      async liveSpeechEnd(liveId) {
        const targetId = liveId ?? get().live.liveId;
        if (!targetId) return;
        await link.call("live.speechEnd", { liveId: targetId });
      },

      async liveConfirm(actionId, allow, rememberForSession, liveId) {
        const targetId = liveId ?? get().live.liveId;
        if (!targetId) throw RpcError.app("not_found", "当前没有运行中的 Live 会话");
        set((state) => ({
          live: state.live.pendingConfirm?.actionId === actionId
            ? { ...state.live, pendingConfirm: undefined }
            : state.live,
        }));
        await link.call("live.confirm", { liveId: targetId, actionId, allow, rememberForSession });
      },

      async liveGetProfiles() {
        const result = await link.call("live.profiles.get", {});
        set((state) => ({
          live: { ...state.live, profiles: result.profiles, defaultProfileId: result.defaultProfileId },
        }));
        return result;
      },

      async liveSetProfile(profiles, defaultProfileId) {
        await link.call("live.profiles.set", { profiles, defaultProfileId });
        const refreshed = await link.call("live.profiles.get", {});
        set((state) => ({
          live: { ...state.live, profiles: refreshed.profiles, defaultProfileId: refreshed.defaultProfileId },
        }));
      },

      async liveSetSecret(profileId, apiKey) {
        const result = await link.call("live.secret.set", { profileId, apiKey });
        const refreshed = await link.call("live.profiles.get", {}).catch(() => undefined);
        set((state) => ({
          live: refreshed
            ? { ...state.live, profiles: refreshed.profiles, defaultProfileId: refreshed.defaultProfileId }
            : {
                ...state.live,
                profiles: state.live.profiles.map((profile) =>
                  profile.id === profileId
                    ? { ...profile, configured: result.configured, hint: result.hint }
                    : profile,
                ),
              },
        }));
        return { configured: result.configured, hint: result.hint };
      },

      async liveSendAudio(params) {
        await link.call("live.audio", params);
      },

      async liveMemoryGet() {
        try {
          const result = await link.call("live.memory.get", {});
          set((state) => ({ live: reduceLiveMemory(state.live, result) }));
          return result;
        } catch (error) {
          if (isLiveMemoryUnsupportedError(error)) {
            set((state) => ({ live: reduceLiveMemory(state.live, undefined) }));
            return undefined;
          }
          throw error;
        }
      },

      async liveMemoryScan(params = {}) {
        const previous = get().live.memory;
        if (previous) {
          set((state) => ({
            live: state.live.memory
              ? {
                  ...state.live,
                  memory: {
                    ...state.live.memory,
                    needsPrompt: false,
                    prompted: true,
                    optedIn: true,
                    includeBookmarks: params.includeBookmarks ?? state.live.memory.includeBookmarks,
                    scanning: true,
                    error: undefined,
                  },
                }
              : state.live,
          }));
        }
        try {
          const timeoutMs = params.background === false ? 90_000 : 30_000;
          const result = await link.call("live.memory.scan", params, timeoutMs);
          set((state) => ({ live: reduceLiveMemory(state.live, result) }));
          return result;
        } catch (error) {
          if (isLiveMemoryUnsupportedError(error)) {
            set((state) => ({ live: reduceLiveMemory(state.live, undefined) }));
            return undefined;
          }
          if (previous) {
            set((state) => ({
              live: {
                ...state.live,
                memory: {
                  ...previous,
                  scanning: false,
                  error: describeError(error),
                },
              },
            }));
          }
          throw error;
        }
      },

      async liveMemorySet(params) {
        const previous = get().live.memory;
        if (params.dismissed && previous) {
          set((state) => ({
            live: state.live.memory
              ? {
                  ...state.live,
                  memory: {
                    ...state.live.memory,
                    needsPrompt: false,
                    prompted: true,
                    error: undefined,
                  },
                }
              : state.live,
          }));
        }
        try {
          const result = await link.call("live.memory.set", params);
          set((state) => ({ live: reduceLiveMemory(state.live, result) }));
          return result;
        } catch (error) {
          if (isLiveMemoryUnsupportedError(error)) {
            set((state) => ({ live: reduceLiveMemory(state.live, undefined) }));
            return undefined;
          }
          if (params.dismissed && previous) {
            set((state) => ({ live: reduceLiveMemory(state.live, previous) }));
          }
          throw error;
        }
      },
    };
  });

  let syncEpoch = 0;
  refreshInternal = async (skipMachineInfo = false) => {
    const epochAtStart = syncEpoch;
    const machineAtStart = store.getState().machine;
    void link.call("agents.pending", {}).then(({ interactions }) => {
      store.setState((state) => {
        const next = { ...state.interactions };
        for (const { agent, request } of interactions) {
          if (resolvedInteractions.has(`${agent}\n${request.requestId}`) || next[agent]?.some((pending) => pending.requestId === request.requestId)) continue;
          next[agent] = [...(next[agent] ?? []), request];
        }
        return { interactions: next };
      });
    }).catch(() => {});
    try {
      const machinePromise = skipMachineInfo
        ? Promise.resolve(undefined)
        : link.call("machine.info", {}).then((machine) => {
            // A live metadata update may arrive while the slower session or project list is loading.
            // Commit machine info as soon as it arrives without overwriting a newer machine.changed push.
            store.setState((state) => (state.machine === machineAtStart ? { machine } : {}));
            return machine;
          });
      const [, list, projects] = await Promise.all([
        machinePromise,
        link.call("sessions.list", { limit: 200 }),
        link.call("projects.list", { limit: 100 }),
      ]);
      if (syncEpoch !== epochAtStart) return;
      store.setState((state) => {
        if (state.status === "locked") return state;
        const sessions = { ...state.sessions };
        // A complete list: anything live it doesn't mention was deleted meanwhile.
        if (list.sessions.length < 200) {
          const listed = new Set(list.sessions.map((session) => session.id));
          for (const [id, session] of Object.entries(sessions)) if (!session.archived && !listed.has(id)) delete sessions[id];
        }
        for (const session of list.sessions) sessions[session.id] = session;
        return {
          sessions,
          sessionsNextBefore: list.nextBefore,
          sessionsNextBeforeId: list.nextBeforeId,
          projects: projects.projects,
          sessionsLoaded: true,
          sessionsSynced: true,
          sessionsError: undefined,
        };
      });
    } catch (error) {
      if (syncEpoch === epochAtStart) store.setState({ sessionsError: describeError(error) });
    }
  };

  if (options.snapshotStorage) {
    const storage = options.snapshotStorage;
    const maxPersistedViews = Math.max(1, maxClosedViews || 12);
    const buildSnapshot = (state: ClientState): ClientSnapshot | undefined => {
      if (!state.sessionsLoaded || state.status === "locked" || state.machine?.locked) return undefined;
      const sessions = Object.values(state.sessions)
        .filter((s) => !s.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 200);
      const orderedIds: string[] = [];
      const seenIds = new Set<string>();
      for (const id of closedViews) {
        if (!state.open[id] && !seenIds.has(id)) {
          seenIds.add(id);
          orderedIds.push(id);
        }
      }
      for (const id of Object.keys(state.open)) {
        if (!seenIds.has(id)) {
          seenIds.add(id);
          orderedIds.push(id);
        }
      }
      const views: SessionView[] = [];
      const deferredViewIds: string[] = [];
      for (const id of orderedIds.slice(-maxPersistedViews)) {
        if (deferredViews.has(id)) {
          deferredViewIds.push(id);
          continue;
        }
        const view = state.views[id];
        if (!view) continue;
        const clean = sanitizeViewForSnapshot(view);
        if (clean.lastSeq > 0 || clean.items.length > 0) views.push(clean);
      }
      return {
        ...(state.machine && !state.machine.locked ? { machine: state.machine } : {}),
        sessions,
        ...(state.sessionsNextBefore !== undefined ? { sessionsNextBefore: state.sessionsNextBefore } : {}),
        ...(state.sessionsNextBeforeId !== undefined ? { sessionsNextBeforeId: state.sessionsNextBeforeId } : {}),
        projects: state.projects.slice(0, 100),
        views,
        ...(deferredViewIds.length ? { deferredViewIds } : {}),
        savedAt: Date.now(),
      };
    };

    flushSnapshotNow = () => {
      if (snapshotSaveTimer) {
        clearTimeout(snapshotSaveTimer);
        snapshotSaveTimer = undefined;
      }
      if (!snapshotDirty) return;
      snapshotDirty = false;
      const snap = buildSnapshot(store.getState());
      if (!snap) return;
      try {
        storage.save(snapshotKey, snap);
      } catch {
        // Snapshot errors must never interrupt UI or session traffic.
      }
    };

    store.subscribe((state, previous) => {
      if (suppressSnapshotSave) return;
      if (state.status === "locked" || state.machine?.locked) return;
      if (!state.sessionsLoaded) return;
      if (
        state.sessions === previous.sessions &&
        state.projects === previous.projects &&
        state.views === previous.views &&
        state.machine === previous.machine &&
        state.sessionsLoaded === previous.sessionsLoaded
      ) {
        return;
      }
      snapshotDirty = true;
      // True trailing debounce so 60 Hz streaming does not clone and persist full snapshots every
      // `snapshotDebounceMs`; once a turn pauses or finishes, one clean write lands after the delay.
      if (snapshotSaveTimer) clearTimeout(snapshotSaveTimer);
      snapshotSaveTimer = setTimeout(flushSnapshotNow, snapshotDebounceMs);
    });

    const hydrateSnapshot = (snap: ClientSnapshot | undefined | null) => {
      if (!snap || typeof snap !== "object") return;
      const nowState = store.getState();
      if (nowState.status === "locked" || nowState.sessionsLoaded) return;
      suppressSnapshotSave = true;
      try {
        store.setState((state) => {
          if (state.status === "locked" || state.sessionsLoaded) return state;
          const sessions: Record<string, SessionSummary> = { ...state.sessions };
          for (const session of Array.isArray(snap.sessions) ? snap.sessions : []) {
            if (!session?.id) continue;
            if (!sessions[session.id] || sessions[session.id]!.updatedAt <= session.updatedAt) {
              sessions[session.id] = session;
            }
          }
          const views: Record<string, SessionView> = { ...state.views };
          for (const id of snap.deferredViewIds ?? []) {
            if (!id || state.open[id]) continue;
            deferredViews.add(id);
            closedViews.add(id);
          }
          for (const rawView of Array.isArray(snap.views) ? snap.views : []) {
            if (!rawView?.sessionId || !Array.isArray(rawView.items)) continue;
            const clean = mergeCachedView(rawView, views[rawView.sessionId]);
            views[clean.sessionId] = clean;
            if (!state.open[clean.sessionId]) {
              closedViews.delete(clean.sessionId);
              closedViews.add(clean.sessionId);
            }
          }
          while (closedViews.size > maxClosedViews) {
            const oldest = closedViews.values().next().value as string | undefined;
            if (!oldest) break;
            closedViews.delete(oldest);
            deferredViews.delete(oldest);
            if (!state.open[oldest]) delete views[oldest];
          }
          const machine = state.machine ?? (snap.machine && !snap.machine.locked ? snap.machine : undefined);
          const projects = state.projects.length > 0 ? state.projects : Array.isArray(snap.projects) ? snap.projects : [];
          return {
            ...(machine ? { machine } : {}),
            sessions,
            sessionsNextBefore: snap.sessionsNextBefore,
            sessionsNextBeforeId: snap.sessionsNextBeforeId,
            projects,
            views,
            sessionsLoaded: true,
          };
        });
      } finally {
        suppressSnapshotSave = false;
      }
    };

    try {
      const loaded = storage.loadHead && storage.loadView ? storage.loadHead(snapshotKey) : storage.load(snapshotKey);
      if (loaded && typeof (loaded as Promise<ClientSnapshot | undefined | null>).then === "function") {
        void (loaded as Promise<ClientSnapshot | undefined | null>).then(hydrateSnapshot, () => {});
      } else {
        hydrateSnapshot(loaded as ClientSnapshot | undefined | null);
      }
    } catch {
      // Ignore corrupt snapshot storage on startup.
    }
  }

  if (options.outboxStorage) {
    const storage = options.outboxStorage;
    store.subscribe((state, previous) => {
      if (suppressOutboxSave || state.outbox === previous.outbox) return;
      const items: OutboxItem[] = Object.entries(state.outbox).map(([clientMessageId, entry]) => ({
        clientMessageId,
        sessionId: entry.sessionId,
        content: entry.content,
        ...(outboxPositions.get(clientMessageId) ?? { createdAt: Date.now() }),
      }));
      try {
        storage.save(outboxKey, items);
      } catch {
        // Persistence errors must never block sending or discarding messages.
      }
    });
    const hydrateOutbox = (items: OutboxItem[]) => {
      if (!Array.isArray(items) || items.length === 0) return;
      const hadLocalChanges = Object.keys(store.getState().outbox).length > 0;
      suppressOutboxSave = !hadLocalChanges;
      try {
        store.setState((state) => {
          let outbox = state.outbox;
          let views = state.views;
          let changed = false;
          for (const item of items) {
            if (!item?.clientMessageId || !item.sessionId || !Array.isArray(item.content)) continue;
            if (dismissedOutbox.has(item.clientMessageId) || outbox[item.clientMessageId]) continue;
            const ts = item.createdAt || Date.now();
            const position: LocalMessagePosition = {
              ...(Number.isSafeInteger(item.localAfterSeq) && item.localAfterSeq! >= 0 ? { localAfterSeq: item.localAfterSeq } : {}),
              ...(typeof item.localAfterId === "string" ? { localAfterId: item.localAfterId } : {}),
            };
            outboxPositions.set(item.clientMessageId, { createdAt: ts, ...position });
            outbox = { ...outbox, [item.clientMessageId]: { sessionId: item.sessionId, content: item.content } };
            const currentView = views[item.sessionId] ?? emptyView(item.sessionId);
            if (currentView.index[`local-${item.clientMessageId}`] === undefined) {
              views = {
                ...views,
                [item.sessionId]: restoreLocalMessage(currentView, {
                  kind: "user", id: `local-${item.clientMessageId}`, blocks: item.content, ts, failed: true, pending: false, ...position,
                }),
              };
            }
            changed = true;
          }
          return changed ? { outbox, views } : state;
        });
      } finally {
        suppressOutboxSave = false;
      }
    };
    try {
      const loaded = storage.load(outboxKey);
      if (loaded && typeof (loaded as Promise<OutboxItem[]>).then === "function") {
        void (loaded as Promise<OutboxItem[]>).then(hydrateOutbox, () => {});
      } else if (Array.isArray(loaded)) {
        hydrateOutbox(loaded);
      }
    } catch {
      // Ignore corrupt storage on startup.
    }
  }

  link.onStatus((status, detail) => {
    if (status !== "online") {
      syncEpoch += 1;
      flushEvents();
      replaying.clear();
      earlierRequests.clear();
      resolvedInteractions.clear();
    }
    if (status === "locked") {
      if (snapshotSaveTimer) {
        clearTimeout(snapshotSaveTimer);
        snapshotSaveTimer = undefined;
      }
      snapshotDirty = false;
      closedViews.clear();
      deferredViews.clear();
      clearAllImages();
      queuedContent.clear();
      outboxPositions.clear();
      dismissedOutbox.clear();
      try {
        options.snapshotStorage?.clear?.(snapshotKey);
      } catch {
        // Ignore storage errors while enforcing locked state.
      }
      try {
        if (options.outboxStorage?.clear) options.outboxStorage.clear(outboxKey);
        else options.outboxStorage?.save(outboxKey, []);
      } catch {
        // Ignore storage errors while enforcing locked state.
      }
      suppressOutboxSave = true;
      try {
        store.setState({
          status,
          statusDetail: detail || undefined,
          machine: undefined,
          sessions: {},
          sessionsLoaded: false,
          sessionsSynced: false,
          sessionsError: undefined,
          sessionsNextBefore: undefined,
          sessionsNextBeforeId: undefined,
          archivedNextBefore: undefined,
          archivedNextBeforeId: undefined,
          projects: [],
          views: {},
          notices: {},
          interactions: {},
          ready: {},
          loadingEarlier: {},
          subagents: {},
          workflows: {},
          tasks: {},
          subagentViews: {},
          outbox: {},
          queueing: {},
          promptProgress: {},
      externalLockRejections: {},
          sides: {},
          live: emptyLiveState(),
        });
      } finally {
        suppressOutboxSave = false;
      }
      return;
    }
    store.setState({
      status,
      statusDetail: detail || undefined,
      ...(status !== "online"
        ? {
            sessionsSynced: false,
            notices: {},
            interactions: {},
            ready: {},
            loadingEarlier: {},
            live: resetLiveSession(store.getState().live),
          }
        : {}),
    });
  });
  link.on("agent.interaction", ({ agent, request }) => {
    const key = `${agent}\n${request.requestId}`;
    if ("resolved" in request) resolvedInteractions.add(key); else resolvedInteractions.delete(key);
    store.setState((state) => ({ interactions: { ...state.interactions, [agent]: "resolved" in request
      ? (state.interactions[agent] ?? []).filter((pending) => pending.requestId !== request.requestId)
      : [...(state.interactions[agent] ?? []).filter((pending) => pending.requestId !== request.requestId), request] } }));
  });
  link.on("agent.changed", ({ agent }) =>
    store.setState((state) => {
      if (!state.machine) return {};
      const exists = state.machine.agents.some((entry) => entry.id === agent.id);
      const agents = exists
        ? state.machine.agents.map((entry) => (entry.id === agent.id ? agent : entry))
        : [...state.machine.agents, agent];
      return { machine: { ...state.machine, agents } };
    }),
  );
  link.on("machine.changed", (machine) => store.setState({ machine }));
  link.on("session.notice", ({ sessionId, notice }) => {
    // Each retry of an agent's connection replaces the one before: one line counting up, not a stack.
    const retry = reconnectOf(notice.title, notice.description);
    store.setState((state) => {
      const kept = (state.notices[sessionId] ?? []).filter((shown) => !retry || !reconnectOf(shown.title, shown.description));
      return { notices: { ...state.notices, [sessionId]: [...kept.slice(-4), { ...notice, id: newId() }] } };
    });
  });
  link.on("session.removed", ({ sessionId }) => forget(sessionId));
  link.on("session.side", ({ sessionId, side, closed }) => (closed ? dropSide(sessionId, side.sideId) : putSide(sessionId, side)));
  if (!options.disableLive) {
    link.on("live.state", (event) => store.setState((state) => ({ live: reduceLiveState(state.live, event) })));
    link.on("live.overlay", (event) => store.setState((state) => ({ live: reduceLiveOverlay(state.live, event) })));
    link.on("live.transcript", (event) => store.setState((state) => ({ live: reduceLiveTranscript(state.live, event) })));
    link.on("live.confirmRequired", (event) => store.setState((state) => ({ live: reduceLiveConfirmRequired(state.live, event) })));
    link.on("live.usage", (event) => store.setState((state) => ({ live: reduceLiveUsage(state.live, event) })));
    link.on("live.audioFlush", (event) => store.setState((state) => ({ live: reduceLiveAudioFlush(state.live, event) })));
    link.on("live.memory", (event) => store.setState((state) => ({ live: reduceLiveMemory(state.live, event) })));
  }
  // What the host sends next for this session starts after `startSeq`.
  link.on("session.window", ({ sessionId, startSeq }) => {
    if (!store.getState().open[sessionId]) return;
    cancelEarlier(sessionId);
    if (store.getState().open[sessionId] && !store.getState().ready[sessionId]) {
      replaying.set(sessionId, { startSeq, events: [], seqs: new Map() });
      return;
    }
    flushEvents();
    store.setState((state) => {
      const view = state.views[sessionId];
      if (!view) return state;
      const next = startWindow(view, startSeq);
      return next === view ? state : { views: { ...state.views, [sessionId]: next } };
    });
  });
  link.onSummary((summary) => {
    store.setState((state) => {
      const progress = state.promptProgress[summary.id];
      let promptProgress = state.promptProgress;
      if (progress && (["running", "waiting", "error", "offline"].includes(summary.state) || summary.queue?.some((entry) => entry.clientMessageId === progress.clientMessageId))) {
        promptProgress = { ...promptProgress };
        delete promptProgress[summary.id];
      }
      const cleared = clearQueuedOutbox(state.outbox, state.views, summary);
      return {
        sessions: { ...state.sessions, [summary.id]: summary },
        promptProgress,
        ...(cleared.outbox === state.outbox ? {} : { outbox: cleared.outbox }),
        ...(cleared.views === state.views ? {} : { views: cleared.views }),
      };
    });
  });
  // Only live events animate as they arrive. A history replay becomes one ready snapshot.
  const ingestIncomingEvents = (incoming: SessionEvent[]) => {
    const state = store.getState();
    let liveBatch: SessionEvent[] | undefined;
    for (const event of incoming) {
      // A bookmark lookup can use a temporary RPC subscription just to find its summary.
      // Its replay must not spill into a view created before this batch's timer flushes.
      if (!state.open[event.sessionId]) continue;
      if (!state.ready[event.sessionId]) {
        let replay = replaying.get(event.sessionId);
        if (!replay) replaying.set(event.sessionId, (replay = { events: [], seqs: new Map() }));
        // Deduplicate by seq so subscribe retries never double-buffer the same replay backlog.
        const existing = replay.seqs.get(event.seq);
        if (existing !== undefined) replay.events[existing] = event;
        else {
          replay.seqs.set(event.seq, replay.events.length);
          replay.events.push(event);
        }
        continue;
      }
      (liveBatch ??= []).push(event);
    }
    if (!liveBatch) return;
    // Leading-edge immediate flush eliminates 16 ms TTFT lag when idle, while continuous
    // high-rate token bursts still coalesce to one store update per animation frame.
    // Boundary/control events (ls_turn, ls_permission, etc.) flush immediately without
    // starting a cooldown that would delay the very first token right after ls_turn:started.
    const hasStreamingChunk = liveBatch.some(
      (event) =>
        event.update.sessionUpdate === "agent_message_chunk" ||
        event.update.sessionUpdate === "agent_thought_chunk",
    );
    const hasBoundary = liveBatch.some(
      (event) =>
        event.update.sessionUpdate === "ls_turn" ||
        event.update.sessionUpdate === "ls_permission" ||
        event.update.sessionUpdate === "ls_permission_resolved" ||
        event.update.sessionUpdate === "ls_error" ||
        event.update.sessionUpdate === "user_message_chunk",
    );
    const now = Date.now();
    if (!flushTimer && pending.length === 0 && (hasBoundary || streamCoalesceMs === 0 || now - lastFlushAt >= streamCoalesceMs)) {
      lastFlushAt = hasStreamingChunk && !hasBoundary ? now : 0;
      store.setState((current) => applyBatch(current, liveBatch!));
      return;
    }
    for (const event of liveBatch) pending.push(event);
    if (hasBoundary) {
      flushEvents();
      lastFlushAt = 0;
      return;
    }
    const remaining = streamCoalesceMs - (now - lastFlushAt);
    flushTimer ??= setTimeout(flushEvents, remaining > 0 ? remaining : streamCoalesceMs);
  };
  link.onEvent((event) => ingestIncomingEvents([event]));
  link.on("session.events", ({ events }) => {
    if (Array.isArray(events) && events.length > 0) ingestIncomingEvents(events);
  });
  // Opened while the link was down, or back after a break: the backlog is in, the session can show.
  link.onRestored((summary) => subscribed(summary, true));
  // Refresh the list after every (re)connect. A message sent while offline waits up to 30 s for
  // the link (`call`); one that failed after that stays failed, with its retry button.
  link.onOnline((machine) => {
    if (machine && !machine.locked) {
      store.setState({ machine });
      void refreshInternal(true);
    } else {
      void store.getState().refresh();
    }
  });

  return store;
}
