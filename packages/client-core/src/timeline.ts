import type {
  ContentBlock,
  PermissionOption,
  PermissionResolutionReason,
  PlanEntry,
  Question,
  QuestionAnswer,
  SessionConfigOption,
  SessionDriver,
  SessionEvent,
  SessionState,
  SessionUpdate,
  StopReason,
  ToolCallContent,
  ToolCallLocation,
  ToolCallStatus,
  ToolDetail,
  ToolKind,
} from "@linkshell/wire";
import { agentInboxMessages, type AgentInboxMessage } from "./agent-messages.js";
import { userMessageView } from "./user-message.js";
import { reconnectOf } from "./errors.js";
import { questionOptionName, questionTitle, recommendedLabel } from "./question-wording.js";
import { toolAction } from "./tool-labels.js";
import { workflowIsLive } from "./workflows.js";

// Turns a session's event log into what the UI renders. Pure and immutable:
// each event returns a new view, and only the items it touched are new objects,
// so a streamed token re-renders one row.

import type { AsyncQuestion } from "@linkshell/wire";
export { asyncQuestionReply, questionReplies, answeredQuestions, type AsyncQuestion } from "@linkshell/wire";

export type PermissionOutcome = "allowed" | "denied" | "closed_unknown";

export type TimelineItem =
  | {
      kind: "user";
      id: string;
      blocks: ContentBlock[];
      /** Claude delivers teammate mail through user-role envelopes. */
      agentMessages?: AgentInboxMessage[];
      ts: number;
      /** Sent from this device and not yet confirmed by the host. */
      pending?: boolean;
      /** Last host event already visible when this local prompt was sent. Absent on legacy outbox records. */
      localAfterSeq?: number;
      localAfterId?: string;
      /** The host took it: it shows as said while the agent's own copy is on its way. */
      accepted?: boolean;
      failed?: boolean;
      failureReason?: string;
      failureCode?: string;
    }
  | {
      kind: "agent";
      phase?: "commentary" | "partial_answer" | "final_answer";
      proposedPlan?: true;
      id: string;
      text: string;
      /** Images and links the agent sent alongside its text. */
      attachments?: ContentBlock[];
      senderSessionId?: string;
      recipientSessionId?: string;
      /** Questions it asks without stopping (Codex Desktop): answered with `asyncQuestionReply`. */
      questions?: AsyncQuestion[];
      streaming: boolean;
      /** Streamed chunks settled at a turn/tool boundary without `ls_message_done`. */
      incomplete?: boolean;
      ts: number;
    }
  | { kind: "thought"; id: string; text: string; streaming: boolean; ts: number; endedTs?: number }
  | {
      kind: "tool";
      id: string;
      title: string;
      name?: string;
      toolKind: ToolKind;
      status: ToolCallStatus;
      rawInput?: unknown;
      rawOutput?: unknown;
      locations?: ToolCallLocation[];
      detail?: ToolDetail;
      /** A sub-agent's own timeline, for calls that spawned one. */
      sub?: SessionView;
      content: ToolCallContent[];
      output: string;
      ts: number;
      endedTs?: number;
      /**
       * The timeline it ran in finished its turn while it was still reported running, and its own
       * end never came: it is not running any more, how it ended is unknown. `status` says
       * `completed` so nothing shows it as live; a later report of its end replaces this.
       */
      endUnreported?: true;
      /**
       * Its approval closed without a yes (refused, or cancelled before anyone answered), so it
       * never ran and must not be shown as work done. A report that it is running or finished,
       * or a new request to approve it, clears this.
       */
      approvalClosed?: "declined" | "cancelled";
      /** An exit_plan_mode result with its own full implementation document. */
      hasPlanCard?: true;
      /** Made up for a sub-agent whose own events came before (or without) the call that started it. */
      placeholder?: true;
    }
  | { kind: "plan"; id: string; entries: PlanEntry[]; title?: string; explanation?: string; markdown?: string | null; path?: string | null; ts: number }
  | { kind: "notice"; id: string; level: "info" | "warning"; title: string; detail?: string; ts: number }
  | { kind: "error"; id: string; code: string; message: string; hint?: string; retryable?: boolean; ts: number }
  | { kind: "turn-end"; id: string; stopReason: StopReason; ts: number }
  | { kind: "driver"; id: string; driver: SessionDriver; ts: number }
  | {
      kind: "permission-result";
      id: string;
      title: string;
      detail?: string;
      optionName?: string;
      allowed?: boolean;
      /** Tri-state resolution outcome so closed/expired approvals never render as allowed or denied. */
      outcome?: PermissionOutcome;
      /** Structured reason when supplied by protocol v5+ hosts. */
      resolutionReason?: PermissionResolutionReason;
      /** For a request that asked questions: each with what was answered (none: it was skipped). */
      answers?: { question: string; answer: string }[];
      /** The request was questions, not a permission. */
      asked?: boolean;
      ts: number;
    };

/**
 * Resolves the display outcome for a `permission-result` item, including legacy snapshots
 * written before `outcome` existed.
 */
export function permissionOutcomeOf(
  item: Pick<Extract<TimelineItem, { kind: "permission-result" }>, "outcome" | "allowed">,
): PermissionOutcome {
  if (item.outcome) return item.outcome;
  if (item.allowed === true) return "allowed";
  if (item.allowed === false) return "denied";
  return "closed_unknown";
}

export interface PendingPermission {
  requestId: string;
  childSessionId?: string;
  toolCallId?: string;
  title: string;
  detail?: string;
  tool?: Extract<SessionUpdate, { sessionUpdate: "ls_permission" }>["tool"];
  url?: Extract<SessionUpdate, { sessionUpdate: "ls_permission" }>["url"];
  options: PermissionOption[];
  /** The agent is asking these rather than asking permission: answered with `answer`, or skipped with an option. */
  questions?: Question[];
  ts: number;
}

interface OrphanMessageEnd {
  retracted?: boolean;
  phase?: "commentary" | "partial_answer" | "final_answer";
  questions?: AsyncQuestion[];
  endedTs?: number;
}

/**
 * Serializable pagination metadata persisted in snapshots so `prependEvents` / `loadEarlier()`
 * keeps exact replacement, append-only content, and retraction semantics across cold restarts.
 */
export interface SessionPageMeta {
  replacedText?: Record<string, true>;
  replacedOutput?: Record<string, true>;
  appendedContent?: Record<string, true>;
  orphanMessageEnds?: Record<string, OrphanMessageEnd>;
}

export interface SessionView {
  sessionId: string;
  lastSeq: number;
  /**
   * Events up to this seq aren't loaded: the session opens at its latest
   * turns, and earlier ones are added a page at a time. 0: from the beginning.
   */
  startSeq: number;
  items: TimelineItem[];
  /** id → index into items. */
  index: Record<string, number>;
  /**
   * The last item of each finished turn, by id: where a turn ended, which nothing on screen marks
   * when it simply finished. A message sent while the agent works doesn't end its turn.
   */
  turnBreaks?: string[];
  /** Wall-clock elapsed ms of each finished turn whose start and end were observed, keyed by its turn-break item id. */
  turnDurations?: Record<string, number>;
  permissions: PendingPermission[];
  config: SessionConfigOption[];
  commands: { name: string; description: string; hint?: string }[];
  goal?: import("@linkshell/wire").SessionGoal | null;
  modeId?: string;
  usage?: Omit<Extract<SessionUpdate, { sessionUpdate: "usage_update" }>, "sessionUpdate">;
  state: SessionState;
  turnActive: boolean;
  /** The native turn, when known: repeated starts do not restart its clock or plan. */
  turnId?: string;
  /** When the running turn started, as its `ls_turn` said: the live row counts from it. */
  turnStartedAt?: number;
  driver?: SessionDriver;
  title?: string;
  /** The plan card the current turn updates (in place; see the `plan` update). */
  planId?: string;
  /** The running turn's mode as its `ls_turn` said (`liveTurnMode` reads it); cleared when it ends. */
  turnMode?: string;
  /** Each reported turn mode, by the id of the person's message that started the turn. */
  turnModes?: Record<string, string>;
  /** Serializable cross-page join metadata (omitted when empty for compact snapshots). */
  pageMeta?: SessionPageMeta;
}

export function emptyView(sessionId: string): SessionView {
  const items: TimelineItem[] = [];
  const view: SessionView = {
    sessionId,
    lastSeq: 0,
    startSeq: 0,
    items,
    index: {},
    permissions: [],
    config: [],
    commands: [],
    state: "idle",
    turnActive: false,
  };
  const meta: CommittedViewMeta = {
    itemsRef: items,
    streaming: EMPTY_NUM_SET,
    subs: EMPTY_NUM_SET,
    liveSubs: EMPTY_NUM_SET,
    runningTools: EMPTY_NUM_SET,
    subToolPaths: EMPTY_STR_MAP,
    allToolIds: EMPTY_STR_SET,
  };
  itemsMetaCache.set(items, meta);
  viewMetaCache.set(view, meta);
  return view;
}

// ── helpers ──────────────────────────────────────────────────────────

type LocalUserItem = Extract<TimelineItem, { kind: "user" }>;

export type LocalMessagePosition = Pick<LocalUserItem, "localAfterSeq" | "localAfterId">;

export function localMessagePosition(view?: SessionView): LocalMessagePosition {
  const after = view && lastServerItem(view.items);
  return { ...(view && view.lastSeq > 0 ? { localAfterSeq: view.lastSeq } : {}), ...(after ? { localAfterId: after.id } : {}) };
}

function isLocalBubble(item: TimelineItem): item is LocalUserItem & ({ pending: true } | { failed: true }) {
  return item.kind === "user" && Boolean(item.pending || item.failed);
}

/** Failed and unacknowledged sends aren't server turn boundaries. */
function isUnsentLocal(item: TimelineItem): boolean {
  return item.kind === "user" && Boolean(item.failed || (item.pending && !item.accepted));
}

/** The host log is ordered by sequence. Only the local bubble needs a position on restore;
 * never sort the server history by wall clock (its timestamps need not be monotonic). */
function positionByTime(items: readonly TimelineItem[], ts: number): number {
  let pos = items.length;
  while (pos > 0 && items[pos - 1]!.ts > ts) pos--;
  return pos;
}

function lastServerItem(items: readonly TimelineItem[]): TimelineItem | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (!isUnsentLocal(items[i]!)) return items[i];
  }
  return undefined;
}

const EMPTY_NUM_SET: ReadonlySet<number> = new Set<number>();
const EMPTY_STR_SET: ReadonlySet<string> = new Set<string>();
const EMPTY_STR_MAP: ReadonlyMap<string, string> = new Map<string, string>();

interface CommittedViewMeta {
  readonly itemsRef: readonly TimelineItem[];
  readonly streaming: ReadonlySet<number>;
  readonly subs: ReadonlySet<number>;
  /** Subset of `subs` whose nested timeline currently has active `streaming` or `liveSubs`. */
  readonly liveSubs: ReadonlySet<number>;
  readonly runningTools: ReadonlySet<number>;
  /** Descendant tool call id (at any sub-agent depth) -> direct owning tool id in `view.items`. */
  readonly subToolPaths: ReadonlyMap<string, string>;
  /** Every tool id present in `view` (own `tool` items + all `subToolPaths` keys). */
  readonly allToolIds: ReadonlySet<string>;
}

interface BatchItemsMeta {
  streaming: Set<number>;
  ownedStreaming: boolean;
  subs: Set<number>;
  ownedSubs: boolean;
  liveSubs: Set<number>;
  ownedLiveSubs: boolean;
  runningTools: Set<number>;
  ownedRunningTools: boolean;
  subToolPaths: Map<string, string>;
  ownedSubToolPaths: boolean;
  allToolIds: ReadonlySet<string>;
  baseItems: readonly TimelineItem[];
  minTouchedIdx: number;
}

/**
 * Cross-batch O(1) metadata cache keyed by `SessionView` (and `view.items` for shallow view spreads)
 * so consecutive 16ms `applyEvents` ticks seed `streaming`, `subs`, `runningTools`, and nested
 * sub-agent `subToolPaths` in O(1) without scanning all N historical items, while keeping earlier
 * `SessionView` snapshots 100% immutable via copy-on-write sets/maps.
 */
const viewMetaCache = new WeakMap<SessionView, CommittedViewMeta>();
const itemsMetaCache = new WeakMap<readonly TimelineItem[], CommittedViewMeta>();
// A weak key alone does not break a chain of strong references from the newest
// collection to every previous copy. Keep only bounded, collection-free deltas.
// Pruning a shared ancestor simply makes an older branch use its exact fallback.
interface Delta<T> { prev?: Delta<T>; change?: T }
function recordDelta<K extends object, T>(
  cache: WeakMap<K, Delta<T>>, base: K, next: K, change: T, limit: number,
): void {
  const current = cache.get(next);
  if (current) {
    current.change = change;
    return;
  }
  let parent = cache.get(base);
  if (!parent) cache.set(base, parent = {});
  cache.set(next, { prev: parent, change });
  for (let i = 1; i < limit && parent.prev; i++) parent = parent.prev;
  delete parent.prev;
}
const addedToolChain = new WeakMap<ReadonlySet<string>, Delta<string>>();
const itemsDeltaCache = new WeakMap<readonly TimelineItem[], Delta<number>>();
const itemSeqCache = new WeakMap<TimelineItem, { firstSeq: number; lastSeq: number }>();

/**
 * Returns true in O(1) (up to 12 consecutive batch steps, falling back to reference scan otherwise)
 * when `prev[0 .. prefixLen - 1]` and `next[0 .. prefixLen - 1]` are reference-identical.
 */
export function unchangedTimelinePrefix(
  prev: readonly TimelineItem[],
  next: readonly TimelineItem[],
  prefixLen: number,
): boolean {
  if (prefixLen <= 0 || prev === next) return prev.length >= prefixLen && next.length >= prefixLen;
  if (prev.length < prefixLen || next.length < prefixLen) return false;
  const target = itemsDeltaCache.get(prev);
  let step = itemsDeltaCache.get(next);
  while (target && step?.prev && step.change !== undefined) {
    if (step.change < prefixLen) return false;
    if (step.prev === target) return true;
    step = step.prev;
  }
  for (let i = 0; i < prefixLen; i += 1) {
    if (prev[i] !== next[i]) return false;
  }
  return true;
}

function getCommittedMeta(view: SessionView): CommittedViewMeta {
  const byView = viewMetaCache.get(view);
  if (byView && byView.itemsRef === view.items) return byView;
  const byItems = itemsMetaCache.get(view.items);
  if (byItems) {
    viewMetaCache.set(view, byItems);
    return byItems;
  }
  const streaming = new Set<number>();
  const subs = new Set<number>();
  const liveSubs = new Set<number>();
  const runningTools = new Set<number>();
  const subToolPaths = new Map<string, string>();
  const allToolIds = new Set<string>();
  for (let i = 0; i < view.items.length; i += 1) {
    const entry = view.items[i]!;
    if ((entry.kind === "agent" || entry.kind === "thought") && entry.streaming) streaming.add(i);
    if (entry.kind === "tool") {
      allToolIds.add(entry.id);
      if (reportedRunning(entry.status)) runningTools.add(i);
      if (entry.sub) {
        subs.add(i);
        const subMeta = getCommittedMeta(entry.sub);
        if (subMeta.streaming.size > 0 || subMeta.liveSubs.size > 0) liveSubs.add(i);
        for (const tid of subMeta.allToolIds) {
          subToolPaths.set(tid, entry.id);
          allToolIds.add(tid);
        }
      }
    }
  }
  const built: CommittedViewMeta = {
    itemsRef: view.items,
    streaming: streaming.size > 0 ? streaming : EMPTY_NUM_SET,
    subs: subs.size > 0 ? subs : EMPTY_NUM_SET,
    liveSubs: liveSubs.size > 0 ? liveSubs : EMPTY_NUM_SET,
    runningTools: runningTools.size > 0 ? runningTools : EMPTY_NUM_SET,
    subToolPaths: subToolPaths.size > 0 ? subToolPaths : EMPTY_STR_MAP,
    allToolIds: allToolIds.size > 0 ? allToolIds : EMPTY_STR_SET,
  };
  itemsMetaCache.set(view.items, built);
  viewMetaCache.set(view, built);
  return built;
}

function snapshotBatchMeta(items: readonly TimelineItem[], meta: BatchItemsMeta): CommittedViewMeta {
  return {
    itemsRef: items,
    streaming: meta.streaming,
    subs: meta.subs,
    liveSubs: meta.liveSubs,
    runningTools: meta.runningTools,
    subToolPaths: meta.subToolPaths,
    allToolIds: meta.allToolIds,
  };
}

function syncBatchMeta(items: TimelineItem[], meta: BatchItemsMeta): void {
  itemsMetaCache.set(items, snapshotBatchMeta(items, meta));
  if (meta.baseItems !== items) {
    recordDelta(itemsDeltaCache, meta.baseItems, items, meta.minTouchedIdx, 12);
  }
}

function noteTouchedIndex(meta: BatchItemsMeta, idx: number): void {
  if (idx < meta.minTouchedIdx) meta.minTouchedIdx = idx;
}

function mutStreaming(meta: BatchItemsMeta): Set<number> {
  if (!meta.ownedStreaming) {
    meta.streaming = new Set(meta.streaming);
    meta.ownedStreaming = true;
  }
  return meta.streaming;
}

function mutSubs(meta: BatchItemsMeta): Set<number> {
  if (!meta.ownedSubs) {
    meta.subs = new Set(meta.subs);
    meta.ownedSubs = true;
  }
  return meta.subs;
}

function mutLiveSubs(meta: BatchItemsMeta): Set<number> {
  if (!meta.ownedLiveSubs) {
    meta.liveSubs = new Set(meta.liveSubs);
    meta.ownedLiveSubs = true;
  }
  return meta.liveSubs;
}

function mutRunningTools(meta: BatchItemsMeta): Set<number> {
  if (!meta.ownedRunningTools) {
    meta.runningTools = new Set(meta.runningTools);
    meta.ownedRunningTools = true;
  }
  return meta.runningTools;
}

function mutSubToolPaths(meta: BatchItemsMeta): Map<string, string> {
  if (!meta.ownedSubToolPaths) {
    meta.subToolPaths = new Map(meta.subToolPaths);
    meta.ownedSubToolPaths = true;
  }
  return meta.subToolPaths;
}

function addAllToolId(meta: BatchItemsMeta, id: string): void {
  if (meta.allToolIds.has(id)) return;
  const prev = meta.allToolIds;
  const next = new Set(prev);
  next.add(id);
  recordDelta(addedToolChain, prev, next, id, 24);
  meta.allToolIds = next;
}

function deleteAllToolIds(meta: BatchItemsMeta, ids: Iterable<string>, items: readonly TimelineItem[], index?: Record<string, number>): void {
  let next: Set<string> | undefined;
  for (const id of ids) {
    if (!meta.allToolIds.has(id)) continue;
    // Keep the id if it is still an own tool or still routed through another subagent.
    const ownAt = index ? index[id] : items.findIndex((it) => it.id === id);
    if (ownAt !== undefined && ownAt >= 0 && items[ownAt]?.kind === "tool") continue;
    if (meta.subToolPaths.has(id)) continue;
    next ??= new Set(meta.allToolIds);
    next.delete(id);
  }
  if (next) meta.allToolIds = next;
}

function collectAddedToolsFast(prev: ReadonlySet<string>, next: ReadonlySet<string>): string[] | null {
  if (prev === next) return [];
  if (prev.size === 0) return [...next];
  const added: string[] = [];
  const target = addedToolChain.get(prev);
  let link = addedToolChain.get(next);
  while (target && link?.prev && link.change !== undefined) {
    added.push(link.change);
    if (link.prev === target) return added;
    link = link.prev;
  }
  return null;
}

function findAlternateSubOwner(
  items: readonly TimelineItem[],
  subs: ReadonlySet<number>,
  excludeOwnerId: string,
  toolId: string,
  batch?: BatchState,
): string | undefined {
  for (const idx of subs) {
    const entry = items[idx];
    if (!entry || entry.kind !== "tool" || entry.id === excludeOwnerId || !entry.sub) continue;
    if (getActiveMeta(entry.sub, batch).allToolIds.has(toolId)) return entry.id;
  }
  return undefined;
}

function syncOwnerSubTools(
  meta: BatchItemsMeta,
  ownerId: string,
  prevSubTools: ReadonlySet<string>,
  nextSubTools: ReadonlySet<string>,
  items: TimelineItem[],
  index?: Record<string, number>,
  batch?: BatchState,
): void {
  if (prevSubTools === nextSubTools) return;
  const fastAdded = collectAddedToolsFast(prevSubTools, nextSubTools);
  if (fastAdded !== null) {
    if (fastAdded.length === 0) return;
    const paths = mutSubToolPaths(meta);
    for (let i = fastAdded.length - 1; i >= 0; i -= 1) {
      const tid = fastAdded[i]!;
      paths.set(tid, ownerId);
      addAllToolId(meta, tid);
    }
    syncBatchMeta(items, meta);
    return;
  }
  const paths = mutSubToolPaths(meta);
  const removed: string[] = [];
  for (const tid of prevSubTools) {
    if (!nextSubTools.has(tid) && paths.get(tid) === ownerId) {
      const alt = findAlternateSubOwner(items, meta.subs, ownerId, tid, batch);
      if (alt) paths.set(tid, alt);
      else {
        paths.delete(tid);
        removed.push(tid);
      }
    }
  }
  for (const tid of nextSubTools) {
    if (!prevSubTools.has(tid) || !paths.has(tid)) {
      paths.set(tid, ownerId);
      addAllToolId(meta, tid);
    }
  }
  if (removed.length > 0) deleteAllToolIds(meta, removed, items, index);
  syncBatchMeta(items, meta);
}

/**
 * Per-batch ownership tracker: lets `applyEvents` and `prependEvents` clone
 * `items`/`index`/`turnBreaks` at most once per batch instead of O(N²) per event,
 * while keeping the caller's input `SessionView` strictly immutable.
 */
interface BatchState {
  views: WeakSet<SessionView>;
  items: WeakSet<TimelineItem[]>;
  indexes: WeakSet<Record<string, number>>;
  turnBreaks: WeakSet<string[]>;
  turnDurations: WeakSet<Record<string, number>>;
  pageMetas: WeakSet<SessionPageMeta>;
  metaRecords: WeakSet<object>;
  meta: WeakMap<TimelineItem[], BatchItemsMeta>;
  currentSeq?: number;
}

function createBatch(seq?: number): BatchState {
  return {
    views: new WeakSet(),
    items: new WeakSet(),
    indexes: new WeakSet(),
    turnBreaks: new WeakSet(),
    turnDurations: new WeakSet(),
    pageMetas: new WeakSet(),
    metaRecords: new WeakSet(),
    meta: new WeakMap(),
    currentSeq: seq,
  };
}

function getActiveMeta(
  view: SessionView,
  batch?: BatchState,
): Pick<CommittedViewMeta, "streaming" | "subs" | "liveSubs" | "runningTools" | "subToolPaths" | "allToolIds"> {
  if (batch && batch.items.has(view.items)) {
    const active = batch.meta.get(view.items);
    if (active) return active;
  }
  return getCommittedMeta(view);
}

function subHasLiveStreaming(sub: SessionView, batch?: BatchState): boolean {
  const m = getActiveMeta(sub, batch);
  return m.streaming.size > 0 || m.liveSubs.size > 0;
}

function shiftIndexSetOnInsert(set: ReadonlySet<number>, pos: number): Set<number> {
  const out = new Set<number>();
  for (const idx of set) out.add(idx >= pos ? idx + 1 : idx);
  return out;
}

function shiftIndexSetOnRemove(set: ReadonlySet<number>, removedIdx: number): Set<number> {
  const out = new Set<number>();
  for (const idx of set) {
    if (idx === removedIdx) continue;
    out.add(idx > removedIdx ? idx - 1 : idx);
  }
  return out;
}

function noteItemSeq(item: TimelineItem, prev: TimelineItem | undefined, seq: number | undefined): void {
  if (seq && seq > 0) {
    const earlier = prev ? itemSeqCache.get(prev) : undefined;
    const firstSeq = earlier ? Math.min(earlier.firstSeq, seq) : seq;
    const lastSeq = earlier ? Math.max(earlier.lastSeq, seq) : seq;
    itemSeqCache.set(item, { firstSeq, lastSeq });
  } else if (prev) {
    const earlier = itemSeqCache.get(prev);
    if (earlier) itemSeqCache.set(item, earlier);
  }
}

function trackBatchItem(
  batch: BatchState,
  items: TimelineItem[],
  idx: number,
  item: TimelineItem,
  prev?: TimelineItem,
  explicitPrevSubTools?: ReadonlySet<string>,
  index?: Record<string, number>,
): void {
  noteItemSeq(item, prev, batch.currentSeq);
  const meta = batch.meta.get(items);
  if (!meta) return;
  noteTouchedIndex(meta, idx);

  const isStream = (item.kind === "agent" || item.kind === "thought") && item.streaming;
  if (isStream !== meta.streaming.has(idx)) {
    const s = mutStreaming(meta);
    if (isStream) s.add(idx);
    else s.delete(idx);
  }

  const hasSub = item.kind === "tool" && item.sub !== undefined;
  if (hasSub !== meta.subs.has(idx)) {
    const s = mutSubs(meta);
    if (hasSub) s.add(idx);
    else s.delete(idx);
  }

  const hasLiveSub = hasSub && subHasLiveStreaming(item.sub!, batch);
  if (hasLiveSub !== meta.liveSubs.has(idx)) {
    const ls = mutLiveSubs(meta);
    if (hasLiveSub) ls.add(idx);
    else ls.delete(idx);
  }

  const isRunningTool = item.kind === "tool" && reportedRunning(item.status);
  if (isRunningTool !== meta.runningTools.has(idx)) {
    const r = mutRunningTools(meta);
    if (isRunningTool) r.add(idx);
    else r.delete(idx);
  }

  if (item.kind === "tool") {
    addAllToolId(meta, item.id);
    const prevSubTools =
      explicitPrevSubTools ??
      (prev?.kind === "tool" && prev.sub ? getActiveMeta(prev.sub, batch).allToolIds : EMPTY_STR_SET);
    const nextSubTools = item.sub ? getActiveMeta(item.sub, batch).allToolIds : EMPTY_STR_SET;
    if (prevSubTools !== nextSubTools) {
      syncOwnerSubTools(meta, item.id, prevSubTools, nextSubTools, items, index, batch);
      return;
    }
  } else if (prev?.kind === "tool") {
    const prevSubTools =
      explicitPrevSubTools ?? (prev.sub ? getActiveMeta(prev.sub, batch).allToolIds : EMPTY_STR_SET);
    if (prevSubTools.size > 0) {
      syncOwnerSubTools(meta, prev.id, prevSubTools, EMPTY_STR_SET, items, index, batch);
    }
    deleteAllToolIds(meta, [prev.id], items, index);
  }

  syncBatchMeta(items, meta);
}

function mutableItems(view: SessionView, batch?: BatchState): TimelineItem[] {
  if (!batch) return view.items.slice();
  if (batch.items.has(view.items)) return view.items;
  const base = getCommittedMeta(view);
  const copy = view.items.slice();
  batch.items.add(copy);
  const meta: BatchItemsMeta = {
    streaming: base.streaming as Set<number>,
    ownedStreaming: false,
    subs: base.subs as Set<number>,
    ownedSubs: false,
    liveSubs: base.liveSubs as Set<number>,
    ownedLiveSubs: false,
    runningTools: base.runningTools as Set<number>,
    ownedRunningTools: false,
    subToolPaths: base.subToolPaths as Map<string, string>,
    ownedSubToolPaths: false,
    allToolIds: base.allToolIds,
    baseItems: view.items,
    minTouchedIdx: view.items.length,
  };
  batch.meta.set(copy, meta);
  syncBatchMeta(copy, meta);
  return copy;
}

function mutableIndex(view: SessionView, batch?: BatchState): Record<string, number> {
  if (!batch) return { ...view.index };
  if (batch.indexes.has(view.index)) return view.index;
  const copy = { ...view.index };
  batch.indexes.add(copy);
  return copy;
}

function attachViewMeta(view: SessionView, fallbackSource?: SessionView): SessionView {
  const byItems = itemsMetaCache.get(view.items);
  if (byItems) {
    viewMetaCache.set(view, byItems);
    return view;
  }
  if (fallbackSource && fallbackSource.items === view.items) {
    const existing = viewMetaCache.get(fallbackSource);
    if (existing && existing.itemsRef === view.items) {
      viewMetaCache.set(view, existing);
    }
  }
  return view;
}

function patchView(view: SessionView, patch: Partial<SessionView>, batch?: BatchState): SessionView {
  if (batch && batch.views.has(view)) {
    Object.assign(view, patch);
    if ("pageMeta" in patch && patch.pageMeta === undefined) delete view.pageMeta;
    return attachViewMeta(view);
  }
  const next: SessionView = { ...view, ...patch };
  if ("pageMeta" in patch && patch.pageMeta === undefined) delete next.pageMeta;
  batch?.views.add(next);
  return attachViewMeta(next, view);
}

function upsert(
  view: SessionView,
  item: TimelineItem,
  batch?: BatchState,
  insertAt?: number,
  explicitPrevSubTools?: ReadonlySet<string>,
): SessionView {
  const at = view.index[item.id];
  const items = mutableItems(view, batch);
  if (at !== undefined) {
    const prev = items[at];
    // Failure, acknowledgement, streamed chunks and a matching host echo update the same row.
    items[at] = item;
    if (batch) trackBatchItem(batch, items, at, item, prev, explicitPrevSubTools, view.index);
    return patchView(view, { items }, batch);
  }

  let pos = insertAt ?? items.length;
  if (insertAt === undefined && !isLocalBubble(item)) {
    // Only *older* replayed history belongs before trailing drafts. Live messages and
    // replies belong after them, even if the computer and this device have different clocks.
    while (pos > 0) {
      const draft = items[pos - 1]!;
      if (!isLocalBubble(draft)) break;
      const older = draft.localAfterSeq !== undefined
        ? Math.max(view.startSeq, view.lastSeq) < draft.localAfterSeq
        : item.ts < draft.ts;
      if (!older) break;
      pos--;
    }
  }
  const index = mutableIndex(view, batch);
  if (pos === items.length) {
    items.push(item);
    index[item.id] = pos;
    if (batch) trackBatchItem(batch, items, pos, item, undefined, explicitPrevSubTools, index);
  } else {
    items.splice(pos, 0, item);
    for (let i = pos; i < items.length; i++) index[items[i]!.id] = i;
    if (batch) {
      const meta = batch.meta.get(items);
      if (meta) {
        noteTouchedIndex(meta, pos);
        if (meta.streaming.size > 0) {
          meta.streaming = shiftIndexSetOnInsert(meta.streaming, pos);
          meta.ownedStreaming = true;
        }
        if (meta.subs.size > 0) {
          meta.subs = shiftIndexSetOnInsert(meta.subs, pos);
          meta.ownedSubs = true;
        }
        if (meta.liveSubs.size > 0) {
          meta.liveSubs = shiftIndexSetOnInsert(meta.liveSubs, pos);
          meta.ownedLiveSubs = true;
        }
        if (meta.runningTools.size > 0) {
          meta.runningTools = shiftIndexSetOnInsert(meta.runningTools, pos);
          meta.ownedRunningTools = true;
        }
      }
      trackBatchItem(batch, items, pos, item, undefined, explicitPrevSubTools, index);
    }
  }
  return patchView(view, { items, index }, batch);
}

/** Either storage source may arrive first. An existing server echo always wins. */
export function restoreLocalMessage(view: SessionView, item: LocalUserItem): SessionView {
  if (view.index[item.id] !== undefined) return view;
  const anchor = item.localAfterId === undefined ? undefined : view.index[item.localAfterId];
  let pos: number;
  if (anchor !== undefined) pos = anchor + 1;
  else if (item.localAfterSeq !== undefined && view.startSeq >= item.localAfterSeq) pos = 0;
  else if (item.localAfterSeq !== undefined && view.lastSeq > 0 && view.lastSeq <= item.localAfterSeq) pos = view.items.length;
  else pos = positionByTime(view.items, item.ts);
  while (pos < view.items.length && isLocalBubble(view.items[pos]!) && view.items[pos]!.ts <= item.ts) pos++;
  return upsert(view, item, createBatch(), pos);
}

function get<K extends TimelineItem["kind"]>(view: SessionView, id: string, kind: K): Extract<TimelineItem, { kind: K }> | undefined {
  const at = view.index[id];
  const item = at === undefined ? undefined : view.items[at];
  return item && item.kind === kind ? (item as Extract<TimelineItem, { kind: K }>) : undefined;
}

function appendText(existing: string, block: ContentBlock): string {
  return block.type === "text" ? existing + block.text : existing;
}

type PageMetaFlag = "replacedText" | "replacedOutput" | "appendedContent";

function hasMetaFlag(meta: SessionPageMeta | undefined, flag: PageMetaFlag, id: string): boolean {
  return Boolean(meta?.[flag]?.[id]);
}

function isEmptyRecord(record: Record<string, unknown> | undefined): boolean {
  if (!record) return true;
  for (const _ in record) return false;
  return true;
}

function compactPageMeta(meta: SessionPageMeta): SessionPageMeta | undefined {
  if (isEmptyRecord(meta.replacedText)) delete meta.replacedText;
  if (isEmptyRecord(meta.replacedOutput)) delete meta.replacedOutput;
  if (isEmptyRecord(meta.appendedContent)) delete meta.appendedContent;
  if (isEmptyRecord(meta.orphanMessageEnds)) delete meta.orphanMessageEnds;
  return meta.replacedText || meta.replacedOutput || meta.appendedContent || meta.orphanMessageEnds ? meta : undefined;
}

function mutablePageMeta(view: SessionView, batch?: BatchState): SessionPageMeta {
  const existing = view.pageMeta;
  if (existing && batch?.pageMetas.has(existing)) return existing;
  const copy: SessionPageMeta = existing ? { ...existing } : {};
  batch?.pageMetas.add(copy);
  return copy;
}

function withMetaFlag(view: SessionView, flag: PageMetaFlag, id: string, value: boolean, batch?: BatchState): SessionView {
  if (hasMetaFlag(view.pageMeta, flag, id) === value) return view;
  const meta = mutablePageMeta(view, batch);
  const existing = meta[flag];
  let record: Record<string, true>;
  if (existing && batch?.metaRecords.has(existing)) {
    record = existing;
  } else {
    record = existing ? { ...existing } : {};
    batch?.metaRecords.add(record);
    meta[flag] = record;
  }
  if (value) record[id] = true;
  else delete record[id];
  return patchView(view, { pageMeta: compactPageMeta(meta) }, batch);
}

function clearItemMetaFlags(view: SessionView, id: string, batch?: BatchState): SessionView {
  let next = view;
  if (hasMetaFlag(next.pageMeta, "replacedText", id)) next = withMetaFlag(next, "replacedText", id, false, batch);
  if (hasMetaFlag(next.pageMeta, "replacedOutput", id)) next = withMetaFlag(next, "replacedOutput", id, false, batch);
  if (hasMetaFlag(next.pageMeta, "appendedContent", id)) next = withMetaFlag(next, "appendedContent", id, false, batch);
  return next;
}

function recordOrphanMessageEnd(view: SessionView, id: string, entry: OrphanMessageEnd, batch?: BatchState): SessionView {
  const meta = mutablePageMeta(view, batch);
  const existing = meta.orphanMessageEnds;
  let record: Record<string, OrphanMessageEnd>;
  if (existing && batch?.metaRecords.has(existing)) {
    record = existing;
  } else {
    record = existing ? { ...existing } : {};
    batch?.metaRecords.add(record);
    meta.orphanMessageEnds = record;
  }
  record[id] = entry;
  return patchView(view, { pageMeta: meta }, batch);
}

function setOutMetaFlag(out: SessionPageMeta, flag: PageMetaFlag, id: string): void {
  (out[flag] ??= {})[id] = true;
}

function copyItemFlags(from: SessionPageMeta | undefined, to: SessionPageMeta, id: string): void {
  if (!from) return;
  if (from.replacedText?.[id]) setOutMetaFlag(to, "replacedText", id);
  if (from.replacedOutput?.[id]) setOutMetaFlag(to, "replacedOutput", id);
  if (from.appendedContent?.[id]) setOutMetaFlag(to, "appendedContent", id);
}

/** Stops every streaming message (turn ended, or a message boundary). */
function settleStreaming(view: SessionView, ts: number, batch?: BatchState): SessionView {
  const active = getActiveMeta(view, batch).streaming;
  if (active.size === 0) return view;
  const indices = [...active];
  const items = mutableItems(view, batch);
  for (const i of indices) {
    const item = items[i];
    if (!item || !((item.kind === "agent" || item.kind === "thought") && item.streaming)) continue;
    const next: TimelineItem =
      item.kind === "thought"
        ? { ...item, streaming: false, endedTs: item.endedTs ?? ts }
        : { ...item, streaming: false, incomplete: true };
    items[i] = next;
    if (batch) trackBatchItem(batch, items, i, next, item, undefined, view.index);
  }
  return patchView(view, { items }, batch);
}

/** Stops streaming inside every sub-agent timeline too (the whole turn ended). */
function settleAll(view: SessionView, ts: number, batch?: BatchState): SessionView {
  const settled = settleStreaming(view, ts, batch);
  const liveSubs = getActiveMeta(settled, batch).liveSubs;
  if (liveSubs.size === 0) return settled;
  let items: TimelineItem[] | undefined;
  for (const i of [...liveSubs]) {
    const item = (items ?? settled.items)[i];
    if (!item || item.kind !== "tool" || !item.sub) continue;
    const subMeta = getActiveMeta(item.sub, batch);
    if (subMeta.streaming.size === 0 && subMeta.liveSubs.size === 0) continue;
    const sub = settleAll(item.sub, ts, batch);
    if (sub !== item.sub) {
      items ??= mutableItems(settled, batch);
      const next: ToolItem = { ...item, sub };
      items[i] = next;
      if (batch) trackBatchItem(batch, items, i, next, item, subMeta.allToolIds, settled.index);
    } else if (batch && batch.items.has(settled.items)) {
      const activeMeta = batch.meta.get(settled.items);
      if (activeMeta && activeMeta.liveSubs.has(i)) {
        mutLiveSubs(activeMeta).delete(i);
        syncBatchMeta(settled.items, activeMeta);
      }
    }
  }
  return items ? patchView(settled, { items }, batch) : settled;
}

type ToolItem = Extract<TimelineItem, { kind: "tool" }>;

function reportedRunning(status: ToolCallStatus | undefined): boolean {
  return status === "in_progress" || status === "pending";
}

/** The agent's own word that a call ran, which outweighs how its approval looked to close. */
function reportedRan(status: ToolCallStatus | undefined): boolean {
  return status === "in_progress" || status === "completed";
}

/** Marks (or unmarks) one call as never run, wherever it is: in this timeline or a sub-agent's. */
function markApproval(view: SessionView, id: string, closed: ToolItem["approvalClosed"], batch?: BatchState): SessionView {
  const own = get(view, id, "tool");
  if (own) {
    if (own.approvalClosed === closed) return view;
    const { approvalClosed: _previous, ...rest } = own;
    return upsert(view, closed ? { ...rest, approvalClosed: closed } : rest, batch);
  }
  for (const i of getActiveMeta(view, batch).subs) {
    const item = view.items[i];
    if (!item || item.kind !== "tool" || !item.sub || !findTool(item.sub, id)) continue;
    const prevTools = getActiveMeta(item.sub, batch).allToolIds;
    return upsert(view, { ...item, sub: markApproval(item.sub, id, closed, batch) }, batch, undefined, prevTools);
  }
  return view;
}

/**
 * A sub-agent's call that may rightly still run after the turn that made it ended: its agent
 * reports itself at work, or its own timeline is in a turn. A background agent outlives its turn;
 * nothing else does.
 */
function outlivesTurn(item: ToolItem): boolean {
  const detail = item.detail;
  if (detail?.type !== "subagent" || detail.action !== "spawn") return false;
  if (detail.workflow) return !detail.workflow.state || workflowIsLive(detail.workflow);
  if (detail.state) return detail.state === "running" || detail.state === "paused" || detail.state === "pending";
  return item.sub?.turnActive === true;
}

function settledCall(item: ToolItem, ts: number): ToolItem {
  return { ...item, status: "completed", endUnreported: true, endedTs: item.endedTs ?? ts };
}

/**
 * The timeline's turn ended: a call of it still reported running cannot be, unless it is a
 * sub-agent at work on its own (`outlivesTurn`). Its end was not reported; it stops showing as live.
 * Only this timeline's own calls: a sub-agent's are settled by its own turn's end.
 */
function settleCalls(view: SessionView, ts: number, batch?: BatchState): SessionView {
  const running = getActiveMeta(view, batch).runningTools;
  if (running.size === 0) return view;
  let items: TimelineItem[] | undefined;
  for (const i of [...running]) {
    const item = (items ?? view.items)[i];
    if (!item || item.kind !== "tool" || !reportedRunning(item.status) || outlivesTurn(item)) continue;
    items ??= mutableItems(view, batch);
    const next = settledCall(item, ts);
    items[i] = next;
    if (batch) trackBatchItem(batch, items, i, next, item, undefined, view.index);
  }
  return items ? patchView(view, { items }, batch) : view;
}

/**
 * What a new report makes of a call's status. A call that ended stays ended when it is announced
 * again (`tool_call`): an agent re-reading its transcript announces old calls again as running.
 * One the client settled at its turn's end runs again only when it is reported running while its
 * timeline is in a turn.
 */
function nextStatus(existing: ToolItem | undefined, reported: ToolCallStatus | undefined, view: SessionView): { status: ToolCallStatus | undefined; keep: boolean } {
  if (!existing || !reportedRunning(reported) || reportedRunning(existing.status)) return { status: reported, keep: false };
  if (existing.endUnreported && view.turnActive) return { status: reported, keep: false };
  return { status: existing.status, keep: true };
}

function parentOf(update: SessionUpdate): string | undefined {
  switch (update.sessionUpdate) {
    case "ls_message":
    case "agent_message_chunk":
    case "agent_thought_chunk":
    case "tool_call":
    case "tool_call_update":
    case "ls_message_done":
    case "ls_turn":
    case "plan":
    case "ls_notice":
    case "ls_error":
      return update.parentToolCallId;
    default:
      return undefined;
  }
}

/** Questions with what was answered, as text: the options' labels, then the user's own words. */
function answered(questions: Question[], answers: QuestionAnswer[]): { question: string; answer: string }[] {
  return questions.flatMap((question) => {
    const answer = answers.find((entry) => entry.id === question.id);
    if (!answer) return [];
    const picked = answer.values.filter(Boolean).map((value) => {
      const label = question.options?.find((option) => option.value === value)?.label;
      return label === undefined ? value : recommendedLabel(label).text;
    });
    const said = [...(question.secret && picked.length > 0 ? ["••••••"] : picked), ...(answer.other ? [answer.other] : [])];
    return said.length > 0 ? [{ question: question.header ?? question.text, answer: said.join("，") }] : [];
  });
}

function syncInPlaceChildMeta(
  view: SessionView,
  ownerId: string,
  sub: SessionView,
  prevTools: ReadonlySet<string>,
  nextTools: ReadonlySet<string>,
  batch?: BatchState,
): SessionView {
  if (!batch) return view;
  const idx = view.index[ownerId];
  const curMeta = getActiveMeta(view, batch);
  const isLive = subHasLiveStreaming(sub, batch);
  const liveChanged = idx !== undefined && isLive !== curMeta.liveSubs.has(idx);
  const toolsChanged = prevTools !== nextTools;
  if (!toolsChanged && !liveChanged) return view;
  const items = mutableItems(view, batch);
  const activeMeta = batch.meta.get(items);
  if (activeMeta) {
    if (liveChanged && idx !== undefined) {
      const ls = mutLiveSubs(activeMeta);
      if (isLive) ls.add(idx);
      else ls.delete(idx);
    }
    if (toolsChanged) {
      syncOwnerSubTools(activeMeta, ownerId, prevTools, nextTools, items, view.index, batch);
    } else {
      syncBatchMeta(items, activeMeta);
    }
  }
  return patchView(view, { items }, batch);
}

/** Routes a sub-agent's update into its spawning tool call's own timeline. */
function applyToChild(view: SessionView, parentId: string, update: SessionUpdate, ts: number, key: string, batch?: BatchState): SessionView {
  const ownParent = get(view, parentId, "tool");
  if (!ownParent) {
    const meta = getActiveMeta(view, batch);
    const holderId = meta.subToolPaths.get(parentId);
    if (holderId !== undefined) {
      const item = get(view, holderId, "tool");
      if (item?.sub && findTool(item.sub, parentId)) {
        const prevTools = getActiveMeta(item.sub, batch).allToolIds;
        const nextSub = applyToChild(item.sub, parentId, update, ts, key, batch);
        const nextTools = getActiveMeta(nextSub, batch).allToolIds;
        if (nextSub === item.sub) {
          return syncInPlaceChildMeta(view, item.id, nextSub, prevTools, nextTools, batch);
        }
        return upsert(view, { ...item, sub: nextSub }, batch, undefined, prevTools);
      }
    } else if (meta.allToolIds.has(parentId)) {
      for (const idx of meta.subs) {
        const item = view.items[idx];
        if (!item || item.kind !== "tool" || !item.sub || !findTool(item.sub, parentId)) continue;
        const prevTools = getActiveMeta(item.sub, batch).allToolIds;
        const nextSub = applyToChild(item.sub, parentId, update, ts, key, batch);
        return nextSub === item.sub ? view : upsert(view, { ...item, sub: nextSub }, batch, undefined, prevTools);
      }
    }
  }
  const parent: Extract<TimelineItem, { kind: "tool" }> = ownParent ?? {
    kind: "tool",
    id: parentId,
    title: "Sub-agent",
    toolKind: "other",
    status: "in_progress",
    detail: { type: "subagent", action: "spawn" },
    content: [],
    output: "",
    ts,
    placeholder: true,
  };
  const prevTools = parent.sub ? getActiveMeta(parent.sub, batch).allToolIds : EMPTY_STR_SET;
  const inner = { ...update, parentToolCallId: undefined } as SessionUpdate;
  const baseSub = parent.sub ?? emptyView(view.sessionId);
  const wasActive = baseSub.turnActive;
  if (!parent.sub && batch) batch.views.add(baseSub);
  const sub = applyUpdateInternal(baseSub, inner, ts, key, batch);
  const nextTools = getActiveMeta(sub, batch).allToolIds;
  const nextParent = followOwnTimeline(parent, wasActive, sub, ts);
  if (sub === parent.sub && nextParent === parent) {
    return syncInPlaceChildMeta(view, parent.id, sub, prevTools, nextTools, batch);
  }
  return upsert(view, { ...nextParent, sub }, batch, undefined, prevTools);
}

/**
 * A sub-agent's call as its own timeline tells it: one settled at its turn's end runs again when
 * its agent starts a turn; one only known from its agent's events (a placeholder) runs while that
 * agent is in a turn.
 */
function followOwnTimeline(parent: ToolItem, wasActive: boolean, sub: SessionView, ts: number): ToolItem {
  if (sub.turnActive && parent.endUnreported) {
    const { endUnreported: _settled, endedTs: _ended, ...rest } = parent;
    return { ...rest, status: "in_progress" };
  }
  if (!parent.placeholder || parent.detail?.type !== "subagent" || parent.detail.state || parent.detail.workflow) return parent;
  if (sub.turnActive && !reportedRunning(parent.status)) {
    const { endUnreported: _settled, endedTs: _ended, ...rest } = parent;
    return { ...rest, status: "in_progress" };
  }
  if (wasActive && !sub.turnActive && reportedRunning(parent.status)) return settledCall(parent, ts);
  return parent;
}

/**
 * A sub-agent's events can come before the call that started it (a fork spawned by a fork), so
 * they were kept under a placeholder at the top. When that call is announced under its real
 * parent, the placeholder's timeline moves there: a call is in one place.
 */
function adoptPlaceholder(view: SessionView, update: Extract<SessionUpdate, { sessionUpdate: "tool_call" }>, ts: number, key: string, batch?: BatchState): SessionView {
  const found = get(view, update.toolCallId, "tool");
  const stray = found?.placeholder ? found : undefined;
  const routed = applyToChild(stray ? removeItemInternal(view, stray.id, batch) : view, update.parentToolCallId!, update, ts, key, batch);
  if (!stray?.sub) return routed;
  return withTool(routed, update.toolCallId, (placed) => ({ ...placed, sub: placed.sub ? placed.sub : stray.sub }), batch);
}

/** Replaces a call wherever it is in the tree of timelines. */
function withTool(view: SessionView, id: string, change: (item: ToolItem) => ToolItem, batch?: BatchState): SessionView {
  const own = get(view, id, "tool");
  if (own) {
    const prevTools = own.sub ? getActiveMeta(own.sub, batch).allToolIds : EMPTY_STR_SET;
    return upsert(view, change(own), batch, undefined, prevTools);
  }
  const meta = getActiveMeta(view, batch);
  const holderId = meta.subToolPaths.get(id);
  if (holderId !== undefined) {
    const item = get(view, holderId, "tool");
    if (item?.sub && findTool(item.sub, id)) {
      const prevTools = getActiveMeta(item.sub, batch).allToolIds;
      const nextSub = withTool(item.sub, id, change, batch);
      const nextTools = getActiveMeta(nextSub, batch).allToolIds;
      if (nextSub === item.sub) {
        return syncInPlaceChildMeta(view, item.id, nextSub, prevTools, nextTools, batch);
      }
      return upsert(view, { ...item, sub: nextSub }, batch, undefined, prevTools);
    }
  }
  if (!meta.allToolIds.has(id)) return view;
  for (const idx of meta.subs) {
    const item = view.items[idx];
    if (!item || item.kind !== "tool" || !item.sub || !findTool(item.sub, id)) continue;
    const prevTools = getActiveMeta(item.sub, batch).allToolIds;
    return upsert(view, { ...item, sub: withTool(item.sub, id, change, batch) }, batch, undefined, prevTools);
  }
  return view;
}

/** The Claude app's end-of-turn box (its `wrap_up` tool): the recap, and what it asks. */
function isWrapUp(item: TimelineItem): boolean {
  return item.kind === "tool" && toolAction(item) === "wrap_up";
}

/** Implementation documents stay where they were proposed. Only the ongoing
 * checklist follows subsequent work to the end of the turn. */
function isTurnPlan(item: TimelineItem): boolean {
  return item.kind === "plan" && !(item.markdown && item.id.startsWith("plan:agy-plan:"));
}

/** Something the person wrote, not an event, a note from another session or the app's own context. */
function saidByPerson(item: TimelineItem): boolean {
  if (item.kind !== "user" || item.agentMessages?.length) return false;
  const view = userMessageView(item.blocks);
  return !view.hidden && !view.event;
}

/**
 * Where the cards that sum a turn up are shown: its plan and the Claude app's end-of-turn box, at
 * the end of the turn, as the Claude app and Codex keep them — the plan's latest state under
 * everything the turn has done so far, moving down as the turn goes on and updated in place, and
 * the box under it — rather than where they were written. A finished turn's cards stay at its end,
 * above its "turn ended" line. The last box stays at the bottom until the person writes again, as
 * the Claude app keeps it: turns the agent ran on its own since (a session it started reporting
 * back) go above it. The same array comes back when nothing moves.
 */
export function cardsAtTurnEnd(items: TimelineItem[], turnBreaks?: readonly string[]): TimelineItem[] {
  if (!items.some((item) => isTurnPlan(item) || isWrapUp(item))) return items;
  const ends = new Set(turnBreaks);
  // An agent that never says where its turns end: each message of the person's starts one.
  const byMessage = ends.size === 0;
  const out: TimelineItem[] = [];
  let plans: TimelineItem[] = [];
  let boxes: TimelineItem[] = [];
  const holding = () => plans.length > 0 || boxes.length > 0;
  const flush = () => { out.push(...plans, ...boxes); plans = []; boxes = []; };
  // A turn that ended at a thought: the words of the same message, when they come next, end it.
  let wordsOf: string | undefined;
  for (const item of items) {
    const words = wordsOf !== undefined && item.kind === "agent" && item.id === wordsOf;
    if (wordsOf !== undefined && !words) flush();
    wordsOf = undefined;
    const box = isWrapUp(item);
    if (box || isTurnPlan(item)) {
      (box ? boxes : plans).push(item);
      if (ends.has(item.id)) flush();
      continue;
    }
    if (holding() && (item.kind === "turn-end" || (byMessage && item.kind === "user"))) flush();
    out.push(item);
    if (holding() && (ends.has(item.id) || words)) {
      if (item.kind === "thought") wordsOf = item.id.replace(/^thought:/, "");
      else flush();
    }
  }
  flush();
  let last = out.length - 1;
  while (last >= 0 && !isWrapUp(out[last]!)) last -= 1;
  if (last >= 0 && last < out.length - 1 && !out.slice(last + 1).some(saidByPerson)) out.push(...out.splice(last, 1));
  return out.every((item, index) => item === items[index]) ? items : out;
}

/**
 * The end-of-turn box still open to an answer: the last one, while the person hasn't written
 * since, as the Claude app keeps its buttons. An earlier box, or one written over, is history.
 */
export function openWrapUp(items: readonly TimelineItem[]): string | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (isWrapUp(item)) return item.id;
    if (saidByPerson(item)) return undefined;
  }
  return undefined;
}

export function findTool(view: SessionView, id: string): Extract<TimelineItem, { kind: "tool" }> | undefined {
  const own = get(view, id, "tool");
  if (own) return own;
  const meta = getActiveMeta(view);
  const holderId = meta.subToolPaths.get(id);
  if (holderId !== undefined) {
    const holder = get(view, holderId, "tool");
    if (holder?.sub) {
      const found = findTool(holder.sub, id);
      if (found) return found;
    }
  }
  if (!meta.allToolIds.has(id)) return undefined;
  for (const idx of meta.subs) {
    const item = view.items[idx];
    if (!item || item.kind !== "tool" || !item.sub) continue;
    const found = findTool(item.sub, id);
    if (found) return found;
  }
  return undefined;
}

// ── reducer ──────────────────────────────────────────────────────────

export function applyUpdate(view: SessionView, update: SessionUpdate, ts: number, key: string): SessionView {
  return applyUpdateInternal(view, update, ts, key, createBatch());
}

function applyUpdateInternal(view: SessionView, update: SessionUpdate, ts: number, key: string, batch?: BatchState): SessionView {
  const parentId = parentOf(update);
  if (parentId) {
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      // A call cannot be inside itself: a fork's transcript repeats the call that started it.
      if (update.toolCallId === parentId) return view;
      if (update.sessionUpdate === "tool_call" && get(view, update.toolCallId, "tool")?.placeholder) return adoptPlaceholder(view, update, ts, key, batch);
    }
    return applyToChild(view, parentId, update, ts, key, batch);
  }
  switch (update.sessionUpdate) {
    case "ls_message": {
      const id = update.role === "thought" ? `thought:${update.messageId}` : update.messageId;
      const role = update.role === "session" ? "agent" : update.role;
      const existing = get(view, id, role);
      if (update.content === undefined && existing) {
        return role === "agent"
          ? upsert(
              view,
              {
                ...existing,
                senderSessionId: update.senderSessionId ?? (existing.kind === "agent" ? existing.senderSessionId : undefined),
                recipientSessionId: update.recipientSessionId ?? (existing.kind === "agent" ? existing.recipientSessionId : undefined),
              } as TimelineItem,
              batch,
            )
          : view;
      }
      const blocks = update.content ?? [];
      const text = blocks.filter((block) => block.type === "text").map((block) => block.text).join("");
      const at = existing?.ts ?? ts;
      if (role === "user") {
        const content = update.append && existing?.kind === "user" ? [...existing.blocks, ...blocks] : blocks;
        return upsertUser(view, existing, { kind: "user", id, blocks: mergeText(content), agentMessages: agentInboxMessages(content), ts: at }, batch);
      }
      if (role === "thought") {
        return upsert(view, { kind: "thought", id, text: (update.append && existing?.kind === "thought" ? existing.text : "") + text, streaming: view.turnActive, ts: at }, batch);
      }
      return upsert(
        view,
        {
          kind: "agent",
          id,
          text: (update.append && existing?.kind === "agent" ? existing.text : "") + text,
          attachments: [...(update.append && existing?.kind === "agent" ? existing.attachments ?? [] : []), ...blocks.filter((block) => block.type !== "text")],
          senderSessionId: update.senderSessionId ?? (existing?.kind === "agent" ? existing.senderSessionId : undefined),
          recipientSessionId: update.recipientSessionId ?? (existing?.kind === "agent" ? existing.recipientSessionId : undefined),
          streaming: view.turnActive,
          ts: at,
        },
        batch,
      );
    }
    case "user_message_chunk": {
      const id = update.messageId ?? `user-${key}`;
      const existing = get(view, id, "user");
      // The host's copy confirms (and replaces) an optimistic one with the same id.
      const blocks = existing && !existing.pending && !existing.failed ? [...existing.blocks, update.content] : [update.content];
      return upsertUser(view, existing, { kind: "user", id, blocks: mergeText(blocks), agentMessages: agentInboxMessages(blocks), ts: existing?.ts ?? ts }, batch);
    }
    case "agent_message_chunk": {
      const existing = get(view, update.messageId, "agent");
      const attachments =
        update.content.type === "text" ? existing?.attachments : [...(existing?.attachments ?? []), update.content];
      const next: TimelineItem = {
        kind: "agent" as const,
        phase: update.phase ?? existing?.phase,
        ...(update.proposedPlan || existing?.proposedPlan ? { proposedPlan: true } : {}),
        id: update.messageId,
        text: appendText(update.replace ? "" : (existing?.text ?? ""), update.content),
        ...(existing?.senderSessionId ? { senderSessionId: existing.senderSessionId } : {}),
        ...(existing?.recipientSessionId ? { recipientSessionId: existing.recipientSessionId } : {}),
        attachments,
        streaming: true,
        ts: existing?.ts ?? ts,
      };
      const upserted = upsert(view, next, batch);
      return update.replace ? withMetaFlag(upserted, "replacedText", update.messageId, true, batch) : upserted;
    }
    case "agent_thought_chunk": {
      const id = `thought:${update.messageId}`;
      const existing = get(view, id, "thought");
      const next: TimelineItem = {
        kind: "thought" as const,
        id,
        text: appendText(update.replace ? "" : (existing?.text ?? ""), update.content),
        streaming: true,
        ts: existing?.ts ?? ts,
      };
      const upserted = upsert(view, next, batch);
      return update.replace ? withMetaFlag(upserted, "replacedText", id, true, batch) : upserted;
    }
    case "ls_message_done": {
      const id = update.role === "thought" ? `thought:${update.messageId}` : update.messageId;
      const agent = get(view, id, "agent");
      if (agent) {
        const questions = update.questions?.length ? update.questions : agent.questions;
        if (!agent.text && !agent.attachments?.length && !questions?.length) {
          const wasReplaced = hasMetaFlag(view.pageMeta, "replacedText", id);
          const removed = removeItemInternal(view, id, batch);
          return wasReplaced ? recordOrphanMessageEnd(removed, id, { retracted: true }, batch) : removed;
        }
        const { incomplete: _incomplete, ...rest } = agent;
        return upsert(
          view,
          {
            ...rest,
            phase: update.phase ?? agent.phase,
            streaming: false,
            ...(questions?.length ? { questions } : {}),
          },
          batch,
        );
      }
      const thought = get(view, id, "thought");
      if (thought) {
        if (!thought.text) {
          const wasReplaced = hasMetaFlag(view.pageMeta, "replacedText", id);
          const removed = removeItemInternal(view, id, batch);
          return wasReplaced ? recordOrphanMessageEnd(removed, id, { retracted: true }, batch) : removed;
        }
        return upsert(
          view,
          { ...thought, streaming: false, endedTs: thought.endedTs ?? ts },
          batch,
        );
      }
      return recordOrphanMessageEnd(
        view,
        id,
        {
          ...(update.phase ? { phase: update.phase } : {}),
          ...(update.questions?.length ? { questions: update.questions } : {}),
          endedTs: ts,
        },
        batch,
      );
    }
    case "tool_call": {
      const existing = get(view, update.toolCallId, "tool");
      const reported = nextStatus(existing, update.status, view);
      const status = reported.status ?? update.status;
      const done = status === "completed" || status === "failed";
      const upserted = upsert(
        settleStreaming(view, ts, batch),
        {
          kind: "tool",
          id: update.toolCallId,
          title: update.title,
          name: update.name ?? existing?.name,
          ...(existing?.hasPlanCard ? { hasPlanCard: true as const } : {}),
          toolKind: update.kind,
          status,
          rawInput: update.rawInput ?? existing?.rawInput,
          rawOutput: update.rawOutput ?? existing?.rawOutput,
          locations: update.locations ?? existing?.locations,
          detail: update.detail ?? existing?.detail,
          sub: existing?.sub,
          content: update.content ?? existing?.content ?? [],
          output: existing?.output ?? "",
          ts: existing?.ts ?? ts,
          endedTs: reported.keep ? existing?.endedTs : done ? ts : existing?.endedTs,
          ...(reported.keep && existing?.endUnreported ? { endUnreported: true as const } : {}),
          ...(existing?.approvalClosed && !reportedRan(update.status) ? { approvalClosed: existing.approvalClosed } : {}),
        },
        batch,
      );
      return update.content !== undefined
        ? withMetaFlag(upserted, "appendedContent", update.toolCallId, false, batch)
        : upserted;
    }
    case "tool_call_update": {
      const existing = get(view, update.toolCallId, "tool");
      const base: ToolItem = existing ?? {
        kind: "tool" as const,
        id: update.toolCallId,
        title: update.title ?? "Tool",
        toolKind: "other" as ToolKind,
        status: "in_progress" as ToolCallStatus,
        content: [],
        output: "",
        ts,
      };
      // An update is the agent's own word on the call: only a call settled here is kept settled.
      const reported = existing?.endUnreported ? nextStatus(existing, update.status, view) : { status: update.status, keep: false };
      const status = reported.status ?? base.status;
      const done = status === "completed" || status === "failed";
      // Its real end replaces the one assumed at its turn's end.
      const settled = Boolean(base.endUnreported) && (reported.keep || update.status === undefined);
      const nextContent = update.content
        ? update.appendContent
          ? [...base.content, ...update.content]
          : update.replaceContent
            ? update.content
            : keepDiffs(base.content, update.content)
        : base.content;
      const isAppendedOnly = update.content
        ? Boolean(update.appendContent && (!existing || hasMetaFlag(view.pageMeta, "appendedContent", update.toolCallId)))
        : Boolean(existing && hasMetaFlag(view.pageMeta, "appendedContent", update.toolCallId));
      const { endUnreported: _assumed, approvalClosed: closed, ...reportedBase } = base;
      let next = upsert(
        view,
        {
          ...reportedBase,
          ...(settled ? { endUnreported: true as const } : {}),
          ...(closed && !reportedRan(update.status) ? { approvalClosed: closed } : {}),
          title: update.title ?? base.title,
          name: update.name ?? base.name,
          toolKind: update.kind ?? base.toolKind,
          rawInput: update.rawInput === undefined ? base.rawInput : update.rawInput,
          locations: update.locations ?? base.locations,
          detail: update.detail ?? base.detail,
          status,
          content: nextContent,
          output: update.replaceOutput ?? (update.appendOutput ? base.output + update.appendOutput : base.output),
          rawOutput: update.rawOutput === undefined ? base.rawOutput : update.rawOutput,
          endedTs: settled || reported.keep ? base.endedTs : done ? (base.endUnreported ? ts : (base.endedTs ?? ts)) : update.status ? undefined : base.endedTs,
          sub: done && base.sub ? settleAll(base.sub, ts, batch) : base.sub,
        },
        batch,
      );
      if (update.replaceOutput !== undefined) {
        next = withMetaFlag(next, "replacedOutput", update.toolCallId, true, batch);
      }
      if (update.content !== undefined) {
        next = withMetaFlag(next, "appendedContent", update.toolCallId, isAppendedOnly, batch);
      }
      return next;
    }
    case "plan": {
      // One card per plan, updated in place. Without an id that is one per turn; a plan the agent
      // names (one list it keeps working through, turn after turn) has one card, which an update
      // in a later turn takes down to that turn: its latest state is where the reader is.
      const id = update.planId ? `plan:${update.planId}` : view.planId ?? `plan-${key}`;
      const callId = update.planId?.startsWith("agy-plan:") ? update.planId.slice("agy-plan:".length) : undefined;
      const implementation = !!(callId && update.markdown && !update.removed);
      const call = callId ? get(view, callId, "tool") : undefined;
      if (call?.name === "exit_plan_mode" && !!call.hasPlanCard !== implementation) {
        view = upsert(view, { ...call, hasPlanCard: implementation || undefined }, batch);
      }
      if (update.removed) return removeItemInternal(view, id, batch);
      const earlier = get(view, id, "plan");
      const base = earlier && !implementation && view.planId !== id ? moveOut(view, id, batch) : view;
      const next = upsert(
        base,
        {
          kind: "plan",
          id,
          entries: update.entries,
          title: update.title,
          ...(update.explanation !== undefined ? { explanation: update.explanation } : {}),
          markdown: update.markdown,
          path: update.path,
          ts: earlier?.ts ?? ts,
        },
        batch,
      );
      // Antigravity emits an implementation document between updates to
      // the same anonymous checklist. It must not become that list's target.
      return implementation ? next : patchView(next, { planId: id }, batch);
    }
    case "available_commands_update":
      return patchView(view, { commands: update.availableCommands }, batch);
    case "ls_goal":
      return patchView(view, { goal: update.goal }, batch);
    case "current_mode_update":
      return patchView(
        view,
        {
          modeId: update.currentModeId,
          config: view.config.map((option) => (option.category === "mode" ? { ...option, current: update.currentModeId } : option)),
        },
        batch,
      );
    case "ls_config":
      return patchView(view, { config: update.options, modeId: update.options.find((o) => o.category === "mode")?.current ?? view.modeId }, batch);
    case "session_info_update":
      return patchView(view, { title: update.title === null ? undefined : update.title ?? view.title }, batch);
    case "usage_update":
      return patchView(
        view,
        {
          usage: {
            ...view.usage,
            usedTokens: update.usedTokens ?? view.usage?.usedTokens,
            contextWindow: update.contextWindow ?? view.usage?.contextWindow,
            cost: update.cost === undefined ? view.usage?.cost : update.cost,
            tokens: update.tokens ?? view.usage?.tokens,
          },
        },
        batch,
      );
    case "ls_turn":
      if (update.state === "started") {
        // A repeated start (including older agents' mid-turn input) keeps its clock and plan;
        // a different native turn is new even if its predecessor's end was not observed.
        const continuing = view.turnActive && (!update.turnId || update.turnId === view.turnId);
        const mode = typeof update.mode === "string" && update.mode ? update.mode : undefined;
        const starter = mode ? turnStarter(view) : undefined;
        return patchView(
          view,
          {
            turnActive: true,
            state: "running",
            turnId: update.turnId ?? (continuing ? view.turnId : undefined),
            planId: continuing ? view.planId : undefined,
            turnStartedAt: continuing ? view.turnStartedAt ?? ts : ts,
            turnMode: mode ?? (continuing ? view.turnMode : undefined),
            ...(starter && mode && view.turnModes?.[starter] !== mode ? { turnModes: { ...view.turnModes, [starter]: mode } } : {}),
          },
          batch,
        );
      }
      {
        if (view.turnActive && update.turnId && view.turnId && update.turnId !== view.turnId) return view;
        const settled = settleCalls(settleAll(view, ts, batch), ts, batch);
        const ended = patchView(
          settled,
          {
            turnActive: false,
            state: settled.permissions.some((permission) => permission.childSessionId) ? "waiting" : update.stopReason === "error" ? "error" : "idle",
            permissions: settled.permissions.filter((permission) => permission.childSessionId),
            turnMode: undefined,
          },
          batch,
        );
        const last = lastServerItem(ended.items)?.id;
        const elapsed = view.turnStartedAt !== undefined && ts >= view.turnStartedAt ? ts - view.turnStartedAt : undefined;
        let marked = ended;
        if (last && ended.turnBreaks?.at(-1) !== last) {
          if (batch) {
            let turnBreaks: string[];
            if (ended.turnBreaks && batch.turnBreaks.has(ended.turnBreaks)) {
              turnBreaks = ended.turnBreaks;
              turnBreaks.push(last);
            } else {
              turnBreaks = [...(ended.turnBreaks ?? []), last];
              batch.turnBreaks.add(turnBreaks);
            }
            marked = patchView(ended, { turnBreaks }, batch);
          } else {
            marked = { ...ended, turnBreaks: [...(ended.turnBreaks ?? []), last] };
          }
        }
        if (last && elapsed !== undefined && elapsed > 0) {
          if (batch) {
            let turnDurations: Record<string, number>;
            if (marked.turnDurations && batch.turnDurations.has(marked.turnDurations)) {
              turnDurations = marked.turnDurations;
              turnDurations[last] = elapsed;
            } else {
              turnDurations = { ...(marked.turnDurations ?? {}), [last]: elapsed };
              batch.turnDurations.add(turnDurations);
            }
            marked = patchView(marked, { turnDurations }, batch);
          } else {
            marked = { ...marked, turnDurations: { ...(marked.turnDurations ?? {}), [last]: elapsed } };
          }
        }
        // A normal end is implied; limits and refusals must remain visible.
        return update.stopReason && update.stopReason !== "end_turn"
          ? upsert(marked, { kind: "turn-end", id: `turn-end-${key}`, stopReason: update.stopReason, ts }, batch)
          : marked;
      }
    case "ls_status": {
      const turnActive = update.turnActive ?? (update.state === "running" || update.state === "waiting");
      const base = !turnActive && view.turnActive ? settleCalls(settleAll(view, ts, batch), ts, batch) : view;
      // Thread status can precede the new native start; the finished turn's clock and
      // anonymous plan must not carry into that gap or the start that follows it.
      return patchView(
        base,
        {
          state: update.state,
          turnActive,
          ...(turnActive && !view.turnActive ? { turnId: undefined, turnStartedAt: undefined, planId: undefined, turnMode: undefined } : {}),
          ...(!turnActive ? { turnMode: undefined } : {}),
        },
        batch,
      );
    }
    case "ls_permission": {
      if (view.permissions.some((p) => p.requestId === update.requestId)) return view;
      return patchView(
        // Asked again: what an earlier request for this call ended with no longer holds.
        update.toolCallId && !update.questions && !update.url ? markApproval(settleStreaming(view, ts, batch), update.toolCallId, undefined, batch) : settleStreaming(view, ts, batch),
        {
          state: "waiting",
          permissions: [
            ...view.permissions,
            {
              requestId: update.requestId,
              childSessionId: update.childSessionId,
              toolCallId: update.toolCallId,
              title: update.title,
              detail: update.detail,
              tool: update.tool,
              url: update.url,
              options: update.options,
              questions: update.questions,
              ts,
            },
          ],
        },
        batch,
      );
    }
    case "ls_permission_resolved": {
      const request = view.permissions.find((p) => p.requestId === update.requestId);
      if (!request) return view;
      const option = request.options.find((o) => o.optionId === update.optionId);
      const allowed = option ? option.kind.startsWith("allow") : undefined;
      const outcome: PermissionOutcome = option ? (allowed ? "allowed" : "denied") : "closed_unknown";
      const permissions = view.permissions.filter((p) => p.requestId !== update.requestId);
      let next = patchView(
        view,
        {
          permissions,
          state: permissions.length > 0 ? "waiting" : view.turnActive ? "running" : view.state === "waiting" ? "idle" : view.state,
        },
        batch,
      );
      // A question's call ran to ask it, and a sign-in link comes from a call already running; only an
      // approval decides whether a call ran. One answered somewhere else (or closed for a reason we
      // aren't told) says nothing either way.
      if (request.toolCallId && !request.questions && !request.url) {
        const unanswered = update.reason === "cancelled" || update.reason === "expired" || update.reason === "host_restarted";
        if (outcome === "allowed") next = markApproval(next, request.toolCallId, undefined, batch);
        else if (outcome === "denied") next = markApproval(next, request.toolCallId, "declined", batch);
        else if (unanswered) next = markApproval(next, request.toolCallId, "cancelled", batch);
      }
      return upsert(
        next,
        {
          kind: "permission-result",
          id: `perm-${update.requestId}`,
          title: request.questions ? questionTitle(request.title) : request.title,
          detail: request.detail,
          optionName: option && (request.questions ? questionOptionName(option) : option.name),
          allowed,
          outcome,
          ...(update.reason ? { resolutionReason: update.reason } : {}),
          asked: request.questions ? true : undefined,
          answers: request.questions && update.answers ? answered(request.questions, update.answers) : undefined,
          ts,
        },
        batch,
      );
    }
    case "ls_driver": {
      if (view.driver === update.driver) return view;
      // LinkShell's own agent process closing (idle, new settings, a restart) leaves the session
      // LinkShell's. Older hosts report it as a release; it is no handoff, so it changes nothing.
      if (view.driver === "remote" && update.driver === "none") return view;
      const hadDriver = view.driver !== undefined;
      const next = patchView(view, { driver: update.driver }, batch);
      // The first report is just the starting state; later ones are handoffs worth showing.
      return !hadDriver ? next : upsert(next, { kind: "driver", id: `driver-${key}`, driver: update.driver, ts }, batch);
    }
    case "ls_error":
      return upsert(
        settleStreaming(view, ts, batch),
        {
          kind: "error",
          id: `error-${key}`,
          code: update.code,
          message: update.message,
          hint: update.hint,
          ...(update.retryable !== undefined ? { retryable: update.retryable } : {}),
          ts,
        },
        batch,
      );
    case "ls_notice": {
      // An agent retrying its connection reports each attempt; the latest replaces the one before.
      const last = lastServerItem(view.items);
      const id = last?.kind === "notice" && reconnectOf(update.title) && reconnectOf(last.title) ? last.id : `notice-${key}`;
      return upsert(view, { kind: "notice", id, level: update.level, title: update.title, detail: update.detail, ts }, batch);
    }
    case "ls_retracted":
      return retractTurns(view, update, batch);
    default:
      return view;
  }
}

function filterIndexSetBelow(
  set: ReadonlySet<number>,
  limit: number,
): { set: Set<number>; owned: boolean } {
  if (set.size === 0) return { set: EMPTY_NUM_SET as Set<number>, owned: false };
  let hasAbove = false;
  for (const idx of set) {
    if (idx >= limit) {
      hasAbove = true;
      break;
    }
  }
  if (!hasAbove) return { set: set as Set<number>, owned: false };
  const next = new Set<number>();
  for (const idx of set) {
    if (idx < limit) next.add(idx);
  }
  return { set: next, owned: true };
}

function promptTurnEndsInRange(items: readonly TimelineItem[], startIdx: number, endIdx: number): number[] {
  const ends: number[] = [];
  let inTurn = false;
  let sawNonUser = false;
  let lastServerIdx = -1;
  for (let i = startIdx; i <= endIdx; i += 1) {
    const item = items[i]!;
    if (isUnsentLocal(item)) continue;
    if (inTurn && sawNonUser && saidByPerson(item)) {
      ends.push(lastServerIdx);
      inTurn = true;
      sawNonUser = false;
      lastServerIdx = i;
      continue;
    }
    inTurn = true;
    lastServerIdx = i;
    if (item.kind === "turn-end") {
      ends.push(i);
      inTurn = false;
      sawNonUser = false;
      continue;
    }
    if (!saidByPerson(item)) sawNonUser = true;
  }
  if (inTurn && lastServerIdx >= startIdx) ends.push(lastServerIdx);
  return ends;
}

function serverTurnEnds(
  view: SessionView,
  targetTurnCount: number | undefined,
  dropTurns: number | undefined,
): number[] {
  const items = view.items;
  let lastServerIdx = -1;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (!isUnsentLocal(items[i]!)) {
      lastServerIdx = i;
      break;
    }
  }
  if (lastServerIdx < 0) return [];

  const breakIndices: number[] = [];
  if (view.turnBreaks && view.turnBreaks.length > 0) {
    for (const id of view.turnBreaks) {
      const idx = view.index[id];
      if (idx !== undefined && idx >= 0 && idx <= lastServerIdx) {
        if (breakIndices.length === 0 || idx > breakIndices[breakIndices.length - 1]!) {
          breakIndices.push(idx);
        }
      }
    }
  }

  if (breakIndices.length === 0) {
    return promptTurnEndsInRange(items, 0, lastServerIdx);
  }

  const breakEnds = [...breakIndices];
  let lastBreakEnd = breakEnds[breakEnds.length - 1]!;
  if (lastBreakEnd + 1 <= lastServerIdx && items[lastBreakEnd + 1]!.kind === "turn-end") {
    lastBreakEnd += 1;
    breakEnds[breakEnds.length - 1] = lastBreakEnd;
  }
  for (let i = lastBreakEnd + 1; i <= lastServerIdx; i += 1) {
    if (!isUnsentLocal(items[i]!)) {
      breakEnds.push(lastServerIdx);
      break;
    }
  }

  const expectedBefore =
    view.startSeq === 0 && targetTurnCount !== undefined && dropTurns !== undefined
      ? targetTurnCount + dropTurns
      : undefined;
  const needsPrefixSplit =
    (expectedBefore !== undefined && breakEnds.length < expectedBefore) ||
    (dropTurns !== undefined && breakEnds.length < dropTurns);
  if (needsPrefixSplit) {
    let firstBreakEnd = breakEnds[0]!;
    if (firstBreakEnd + 1 <= lastServerIdx && items[firstBreakEnd + 1]!.kind === "turn-end") {
      firstBreakEnd += 1;
    }
    const prefixEnds = promptTurnEndsInRange(items, 0, firstBreakEnd);
    if (prefixEnds.length > 1) {
      prefixEnds[prefixEnds.length - 1] = firstBreakEnd;
      return [...prefixEnds, ...breakEnds.slice(1)];
    }
  }
  return breakEnds;
}

function retractTurns(
  view: SessionView,
  update: Extract<SessionUpdate, { sessionUpdate: "ls_retracted" }>,
  batch?: BatchState,
): SessionView {
  if (update.mode === "code") return view;
  const targetTurnCount =
    typeof update.targetTurnCount === "number" && Number.isInteger(update.targetTurnCount) && update.targetTurnCount >= 0
      ? update.targetTurnCount
      : undefined;
  const dropTurns =
    typeof update.dropTurns === "number" && Number.isInteger(update.dropTurns) && update.dropTurns >= 0
      ? update.dropTurns
      : undefined;
  if (targetTurnCount === undefined && (dropTurns === undefined || dropTurns === 0)) return view;

  const turnEnds = serverTurnEnds(view, targetTurnCount, dropTurns);
  const totalLoadedTurns = turnEnds.length;

  let keepTurns: number;
  if (targetTurnCount === 0) {
    keepTurns = 0;
  } else if (view.startSeq > 0) {
    if (dropTurns !== undefined) {
      if (dropTurns === 0) return view;
      keepTurns = Math.max(0, totalLoadedTurns - dropTurns);
    } else if (targetTurnCount !== undefined && totalLoadedTurns > targetTurnCount) {
      keepTurns = targetTurnCount;
    } else {
      return view;
    }
  } else if (targetTurnCount !== undefined) {
    keepTurns = Math.min(totalLoadedTurns, targetTurnCount);
  } else {
    keepTurns = Math.max(0, totalLoadedTurns - dropTurns!);
  }

  const droppingLoadedTurns = keepTurns < totalLoadedTurns;
  const retractingActiveTurn =
    droppingLoadedTurns ||
    (view.turnActive &&
      ((dropTurns !== undefined && dropTurns > 0) ||
        (targetTurnCount !== undefined && view.startSeq === 0 && targetTurnCount <= totalLoadedTurns)));

  let cutIdx = view.items.length;
  if (droppingLoadedTurns) {
    if (keepTurns <= 0) {
      cutIdx = 0;
    } else {
      let endIdx = turnEnds[keepTurns - 1]!;
      if (endIdx + 1 < view.items.length && view.items[endIdx + 1]!.kind === "turn-end") {
        endIdx += 1;
      }
      cutIdx = endIdx + 1;
    }
  }

  const droppedItems: TimelineItem[] = [];
  const retainedTailDrafts: LocalUserItem[] = [];
  if (cutIdx < view.items.length) {
    for (let i = cutIdx; i < view.items.length; i += 1) {
      const item = view.items[i]!;
      if (isUnsentLocal(item)) retainedTailDrafts.push(item as LocalUserItem);
      else droppedItems.push(item);
    }
  }

  const nextStartSeq = targetTurnCount === 0 ? 0 : view.startSeq;
  if (droppedItems.length === 0 && !retractingActiveTurn && nextStartSeq === view.startSeq) {
    return view;
  }

  if (droppedItems.length === 0) {
    const {
      planId: _pid,
      turnId: _tid,
      turnStartedAt: _tsa,
      turnMode: _tmode,
      ...restEmpty
    } = view;
    const settledEmpty: SessionView = {
      ...restEmpty,
      startSeq: nextStartSeq,
      turnActive: false,
      state: "idle",
      permissions: [],
    };
    batch?.views.add(settledEmpty);
    return attachViewMeta(settledEmpty, view);
  }

  const prevBatchMeta = batch ? batch.meta.get(view.items) : undefined;
  const keptPrefix = cutIdx > 0 ? view.items.slice(0, cutIdx) : [];
  const lastRetainedServer = cutIdx > 0 ? lastServerItem(keptPrefix) : undefined;

  let nextIndex: Record<string, number>;
  if (cutIdx === 0) {
    nextIndex = {};
  } else {
    nextIndex = mutableIndex(view, batch);
    for (const dropped of droppedItems) {
      delete nextIndex[dropped.id];
    }
  }

  const nextItems = keptPrefix;
  for (const draft of retainedTailDrafts) {
    const anchorGone = draft.localAfterId !== undefined && nextIndex[draft.localAfterId] === undefined;
    let reanchored = draft;
    if (anchorGone) {
      const { localAfterId: _oldAnchor, ...draftRest } = draft;
      reanchored = lastRetainedServer
        ? { ...draftRest, localAfterId: lastRetainedServer.id }
        : draftRest;
    }
    nextIndex[reanchored.id] = nextItems.length;
    nextItems.push(reanchored);
  }

  let nextBatchMeta: BatchItemsMeta;
  if (cutIdx === 0) {
    nextBatchMeta = {
      streaming: EMPTY_NUM_SET as Set<number>,
      ownedStreaming: false,
      subs: EMPTY_NUM_SET as Set<number>,
      ownedSubs: false,
      liveSubs: EMPTY_NUM_SET as Set<number>,
      ownedLiveSubs: false,
      runningTools: EMPTY_NUM_SET as Set<number>,
      ownedRunningTools: false,
      subToolPaths: EMPTY_STR_MAP as Map<string, string>,
      ownedSubToolPaths: false,
      allToolIds: EMPTY_STR_SET,
      baseItems: prevBatchMeta ? prevBatchMeta.baseItems : view.items,
      minTouchedIdx: 0,
    };
  } else {
    const baseMeta = getActiveMeta(view, batch);
    const streamingFiltered = filterIndexSetBelow(baseMeta.streaming, cutIdx);
    const subsFiltered = filterIndexSetBelow(baseMeta.subs, cutIdx);
    const liveSubsFiltered = filterIndexSetBelow(baseMeta.liveSubs, cutIdx);
    const runningFiltered = filterIndexSetBelow(baseMeta.runningTools, cutIdx);
    nextBatchMeta = {
      streaming: streamingFiltered.set,
      ownedStreaming: streamingFiltered.owned,
      subs: subsFiltered.set,
      ownedSubs: subsFiltered.owned,
      liveSubs: liveSubsFiltered.set,
      ownedLiveSubs: liveSubsFiltered.owned,
      runningTools: runningFiltered.set,
      ownedRunningTools: runningFiltered.owned,
      subToolPaths: baseMeta.subToolPaths as Map<string, string>,
      ownedSubToolPaths: false,
      allToolIds: baseMeta.allToolIds,
      baseItems: prevBatchMeta ? prevBatchMeta.baseItems : view.items,
      minTouchedIdx: prevBatchMeta ? Math.min(prevBatchMeta.minTouchedIdx, cutIdx) : cutIdx,
    };
    for (const dropped of droppedItems) {
      if (dropped.kind === "tool") {
        if (dropped.sub) {
          const subTools = getActiveMeta(dropped.sub, batch).allToolIds;
          if (subTools.size > 0) {
            syncOwnerSubTools(nextBatchMeta, dropped.id, subTools, EMPTY_STR_SET, nextItems, nextIndex, batch);
          }
        }
        deleteAllToolIds(nextBatchMeta, [dropped.id], nextItems, nextIndex);
      }
    }
  }

  syncBatchMeta(nextItems, nextBatchMeta);
  if (batch) {
    batch.items.add(nextItems);
    batch.indexes.add(nextIndex);
    batch.meta.set(nextItems, nextBatchMeta);
  }

  const turnBreaks = view.turnBreaks?.filter((id) => nextIndex[id] !== undefined);
  let turnDurations: Record<string, number> | undefined;
  if (view.turnDurations) {
    for (const [id, ms] of Object.entries(view.turnDurations)) {
      if (nextIndex[id] !== undefined) (turnDurations ??= {})[id] = ms;
    }
  }
  let turnModes: Record<string, string> | undefined;
  if (view.turnModes) {
    for (const [id, mode] of Object.entries(view.turnModes)) {
      if (nextIndex[id] !== undefined) (turnModes ??= {})[id] = mode;
    }
  }

  let pageMeta = view.pageMeta;
  if (pageMeta) {
    const filtered: SessionPageMeta = {};
    for (const flag of ["replacedText", "replacedOutput", "appendedContent"] as const) {
      const rec = pageMeta[flag];
      if (!rec) continue;
      for (const id of Object.keys(rec)) {
        if (nextIndex[id] !== undefined) setOutMetaFlag(filtered, flag, id);
      }
    }
    if (nextStartSeq > 0 && pageMeta.orphanMessageEnds) {
      filtered.orphanMessageEnds = pageMeta.orphanMessageEnds;
    }
    pageMeta = compactPageMeta(filtered);
  }

  const nextPlanId = !retractingActiveTurn && view.planId && nextIndex[view.planId] !== undefined ? view.planId : undefined;
  const nextPermissions = retractingActiveTurn
    ? []
    : view.permissions.filter((p) => !p.toolCallId || nextBatchMeta.allToolIds.has(p.toolCallId));
  const nextTurnActive = retractingActiveTurn ? false : view.turnActive;
  const nextState: SessionState = nextTurnActive
    ? nextPermissions.length > 0
      ? "waiting"
      : view.state
    : nextPermissions.length > 0
      ? "waiting"
      : "idle";

  const {
    turnBreaks: _tb,
    turnDurations: _td,
    turnModes: _tm,
    pageMeta: _pm,
    planId: _pid,
    turnId: _tid,
    turnStartedAt: _tsa,
    turnMode: _tmode,
    ...rest
  } = view;

  const nextView: SessionView = {
    ...rest,
    startSeq: nextStartSeq,
    items: nextItems,
    index: nextIndex,
    permissions: nextPermissions,
    state: nextState,
    turnActive: nextTurnActive,
    ...(nextTurnActive && view.turnId !== undefined ? { turnId: view.turnId } : {}),
    ...(nextTurnActive && view.turnStartedAt !== undefined ? { turnStartedAt: view.turnStartedAt } : {}),
    ...(nextTurnActive && view.turnMode !== undefined ? { turnMode: view.turnMode } : {}),
    ...(nextPlanId !== undefined ? { planId: nextPlanId } : {}),
    ...(turnBreaks?.length ? { turnBreaks } : {}),
    ...(turnDurations ? { turnDurations } : {}),
    ...(turnModes ? { turnModes } : {}),
    ...(pageMeta ? { pageMeta } : {}),
  };
  if (batch) {
    if (turnBreaks?.length) batch.turnBreaks.add(turnBreaks);
    if (turnDurations) batch.turnDurations.add(turnDurations);
    batch.views.add(nextView);
  }
  return attachViewMeta(nextView);
}

/** The person's message that started the running turn: the first since the last turn ended. */
function turnStarter(view: SessionView): string | undefined {
  const ended = view.turnBreaks?.at(-1);
  let first: string | undefined;
  for (let at = view.items.length - 1; at >= 0; at -= 1) {
    const item = view.items[at]!;
    if (item.id === ended) break;
    if (item.kind === "user" && !isUnsentLocal(item)) first = item.id;
  }
  return first;
}

/** Joins adjacent text blocks (user messages arrive one block per chunk). */
function mergeText(blocks: ContentBlock[]): ContentBlock[] {
  const out: ContentBlock[] = [];
  for (const block of blocks) {
    const last = out[out.length - 1];
    if (block.type === "text" && last?.type === "text") out[out.length - 1] = { type: "text", text: last.text + block.text };
    else out.push(block);
  }
  return out;
}

/** Applies one logged event; events at or below the view's seq are ignored (replays). */
export function applyEvent(view: SessionView, event: SessionEvent): SessionView {
  if (event.seq <= view.lastSeq) return view;
  const batch = createBatch(event.seq);
  const next = applyUpdateInternal(view, event.update, event.ts, String(event.seq), batch);
  return patchView(next, { lastSeq: event.seq }, batch);
}

export function applyEvents(view: SessionView, events: SessionEvent[]): SessionView {
  let first = -1;
  for (let i = 0; i < events.length; i += 1) {
    if (events[i]!.seq > view.lastSeq) {
      first = i;
      break;
    }
  }
  if (first === -1) return view;
  const batch = createBatch();
  let current = view;
  for (let i = first; i < events.length; i += 1) {
    const event = events[i]!;
    if (event.seq <= current.lastSeq) continue;
    batch.currentSeq = event.seq;
    const next = applyUpdateInternal(current, event.update, event.ts, String(event.seq), batch);
    current = patchView(next, { lastSeq: event.seq }, batch);
  }
  return current;
}

/**
 * The host's backlog starts after `startSeq` instead of where the view left
 * off. A view that holds nothing yet just notes it. One that holds events
 * can't be continued and starts over, keeping unsent messages: either events
 * in between are missing (it was away too long), or the backlog starts before
 * what the view has — the host's log is behind the view (its state was reset),
 * and nothing it sends would get past what the view holds.
 */
export function startWindow(view: SessionView, startSeq: number): SessionView {
  if (view.lastSeq === 0) return { ...view, startSeq };
  if (view.lastSeq === startSeq) return view;
  const unsent = view.items.filter((item) => item.kind === "user" && (item.pending || item.failed));
  const index: Record<string, number> = {};
  unsent.forEach((item, i) => {
    index[item.id] = i;
  });
  return { ...emptyView(view.sessionId), startSeq, items: unsent, index };
}

/** Titles the reducer gives a tool call it only saw the end of. */
const STUB_TITLES = new Set(["Tool", "Sub-agent"]);

/**
 * A user message only the agent was meant to read (a reminder, a model switch) gets no item: it
 * would show as nothing, yet still split the run of steps around it.
 */
function upsertUser(view: SessionView, existing: TimelineItem | undefined, item: Extract<TimelineItem, { kind: "user" }>, batch?: BatchState): SessionView {
  if (!existing && !item.agentMessages && userMessageView(item.blocks).hidden) return view;
  return upsert(view, item, batch);
}

function propagateJoinedSeq(earlier: TimelineItem, later: TimelineItem, joined: TimelineItem): TimelineItem {
  const sA = itemSeqCache.get(earlier);
  const sB = itemSeqCache.get(later);
  if (sA && sB) {
    itemSeqCache.set(joined, {
      firstSeq: Math.min(sA.firstSeq, sB.firstSeq),
      lastSeq: Math.max(sA.lastSeq, sB.lastSeq),
    });
  } else if (sA || sB) {
    itemSeqCache.set(joined, (sA ?? sB)!);
  }
  return joined;
}

/** One item seen in two pages: `earlier` has how it began, `later` how it went on. */
function joinItem(
  earlier: TimelineItem,
  later: TimelineItem,
  earlierMeta: SessionPageMeta | undefined,
  laterMeta: SessionPageMeta | undefined,
  outMeta: SessionPageMeta,
): TimelineItem {
  if (earlier.kind === "agent" && later.kind === "agent") {
    const attachments = [...(earlier.attachments ?? []), ...(later.attachments ?? [])];
    const replaced = hasMetaFlag(laterMeta, "replacedText", later.id);
    if (replaced || hasMetaFlag(earlierMeta, "replacedText", earlier.id)) {
      setOutMetaFlag(outMeta, "replacedText", later.id);
    }
    return propagateJoinedSeq(earlier, later, {
      ...later,
      phase: later.phase ?? earlier.phase,
      ...(later.proposedPlan || earlier.proposedPlan ? { proposedPlan: true } : {}),
      text: replaced ? later.text : earlier.text + later.text,
      attachments: attachments.length ? attachments : undefined,
      ts: earlier.ts,
    });
  }
  if (earlier.kind === "thought" && later.kind === "thought") {
    const replaced = hasMetaFlag(laterMeta, "replacedText", later.id);
    if (replaced || hasMetaFlag(earlierMeta, "replacedText", earlier.id)) {
      setOutMetaFlag(outMeta, "replacedText", later.id);
    }
    return propagateJoinedSeq(earlier, later, { ...later, text: replaced ? later.text : earlier.text + later.text, ts: earlier.ts });
  }
  if (earlier.kind === "user" && later.kind === "user") {
    // Paging may discover that a locally failed delivery really did reach the host.
    if (later.pending || later.failed) return earlier;
    const blocks = mergeText([...earlier.blocks, ...later.blocks]);
    return propagateJoinedSeq(earlier, later, { ...later, blocks, agentMessages: agentInboxMessages(blocks), ts: earlier.ts });
  }
  if (earlier.kind === "tool" && later.kind === "tool") {
    const outputReplaced = hasMetaFlag(laterMeta, "replacedOutput", later.id);
    const laterAppended = hasMetaFlag(laterMeta, "appendedContent", later.id);
    const earlierAppended = hasMetaFlag(earlierMeta, "appendedContent", earlier.id);
    const content = later.content.length
      ? laterAppended
        ? [...earlier.content, ...later.content]
        : keepDiffs(earlier.content, later.content)
      : earlier.content;
    if (outputReplaced || hasMetaFlag(earlierMeta, "replacedOutput", earlier.id)) {
      setOutMetaFlag(outMeta, "replacedOutput", later.id);
    }
    if (laterAppended && earlierAppended) {
      setOutMetaFlag(outMeta, "appendedContent", later.id);
    }
    return propagateJoinedSeq(earlier, later, {
      ...later,
      title: STUB_TITLES.has(later.title) ? earlier.title : later.title,
      toolKind: earlier.toolKind,
      rawInput: later.rawInput ?? earlier.rawInput,
      rawOutput: later.rawOutput ?? earlier.rawOutput,
      locations: later.locations ?? earlier.locations,
      detail: later.detail ?? earlier.detail,
      content,
      output: outputReplaced ? later.output : earlier.output + later.output,
      sub: earlier.sub && later.sub ? joinViews(earlier.sub, later.sub) : (later.sub ?? earlier.sub),
      ts: earlier.ts,
      endedTs: later.endedTs ?? earlier.endedTs,
      // The earlier page holds the call that started it: it is no longer made up.
      placeholder: earlier.placeholder && later.placeholder ? true : undefined,
    });
  }
  return later;
}

/** Puts an earlier stretch of a timeline in front of a later one. */
function joinViews(earlier: SessionView, later: SessionView): SessionView {
  const items: TimelineItem[] = [];
  const joined = new Set<string>();
  const earlierMeta = earlier.pageMeta;
  const laterMeta = later.pageMeta;
  const laterEnds = laterMeta?.orphanMessageEnds;
  const outMeta: SessionPageMeta = {};
  const consumedEnds = new Set<string>();
  // A turn that ended with a plan the later page took down now ends with what came before it.
  const moved = new Map<string, string | undefined>();
  for (const item of earlier.items) {
    const at = later.index[item.id];
    if (at === undefined) {
      const orphan = laterEnds?.[item.id];
      if (orphan) {
        consumedEnds.add(item.id);
        if (orphan.retracted) continue;
        if (item.kind === "agent") {
          const questions = orphan.questions?.length ? orphan.questions : item.questions;
          if (!item.text && !item.attachments?.length && !questions?.length) continue;
          const { incomplete: _incomplete, ...rest } = item;
          if (hasMetaFlag(earlierMeta, "replacedText", item.id)) setOutMetaFlag(outMeta, "replacedText", item.id);
          items.push({
            ...rest,
            phase: orphan.phase ?? item.phase,
            streaming: false,
            ...(questions?.length ? { questions } : {}),
          });
          continue;
        }
        if (item.kind === "thought") {
          if (!item.text) continue;
          if (hasMetaFlag(earlierMeta, "replacedText", item.id)) setOutMetaFlag(outMeta, "replacedText", item.id);
          items.push({ ...item, streaming: false, endedTs: item.endedTs ?? orphan.endedTs });
          continue;
        }
      }
      copyItemFlags(earlierMeta, outMeta, item.id);
      items.push(item);
    }
    // A plan updated in a later turn was taken down there: the later place is its place.
    else if (isTurnPlan(item)) moved.set(item.id, items.at(-1)?.id);
    else {
      items.push(joinItem(item, later.items[at]!, earlierMeta, laterMeta, outMeta));
      joined.add(item.id);
    }
  }
  let atPageBoundary = true;
  for (const item of later.items) {
    if (!isLocalBubble(item)) atPageBoundary = false;
    if (!joined.has(item.id)) {
      copyItemFlags(laterMeta, outMeta, item.id);
      // A draft older than the previously loaded window can fall inside this new page.
      if (atPageBoundary && isLocalBubble(item)) {
        const anchor = item.localAfterId === undefined ? -1 : items.findIndex(it => it.id === item.localAfterId);
        let pos = anchor >= 0 ? anchor + 1 : positionByTime(items, item.ts);
        while (pos < items.length && isLocalBubble(items[pos]!) && items[pos]!.ts <= item.ts) pos++;
        items.splice(pos, 0, item);
      } else items.push(item);
    }
  }
  const index: Record<string, number> = {};
  items.forEach((item, i) => {
    index[item.id] = i;
    // A plan and its originating tool call can straddle the page boundary.
    if (item.kind === "tool" && item.name === "exit_plan_mode" && !item.hasPlanCard &&
        get(later, `plan:agy-plan:${item.id}`, "plan")?.markdown) {
      items[i] = { ...item, hasPlanCard: true };
    }
  });
  // Where the earlier page's turns ended, as well as the later page's.
  const before = (earlier.turnBreaks ?? []).flatMap((id) => (moved.has(id) ? (moved.get(id) ? [moved.get(id)!] : []) : [id]));
  const breaks = [...new Set([...before, ...(later.turnBreaks ?? [])])].filter((id) => index[id] !== undefined);
  const durations: Record<string, number> = {};
  if (earlier.turnDurations) {
    for (const [id, ms] of Object.entries(earlier.turnDurations)) {
      const target = moved.has(id) ? moved.get(id) : id;
      if (target && index[target] !== undefined) durations[target] = ms;
    }
  }
  if (later.turnDurations) {
    for (const [id, ms] of Object.entries(later.turnDurations)) {
      if (index[id] !== undefined) durations[id] = ms;
    }
  }
  const hasDurations = Object.keys(durations).length > 0;
  const earlierEnds = earlierMeta?.orphanMessageEnds;
  if (earlierEnds || laterEnds) {
    const remaining: Record<string, OrphanMessageEnd> = earlierEnds ? { ...earlierEnds } : {};
    if (laterEnds) {
      for (const [id, entry] of Object.entries(laterEnds)) {
        if (!consumedEnds.has(id)) remaining[id] = entry;
      }
    }
    if (!isEmptyRecord(remaining)) outMeta.orphanMessageEnds = remaining;
  }
  const pageMeta = compactPageMeta(outMeta);
  const { pageMeta: _oldMeta, ...laterRest } = later;
  const turnModes = earlier.turnModes || later.turnModes ? { ...earlier.turnModes, ...later.turnModes } : undefined;
  return {
    ...laterRest,
    ...(turnModes ? { turnModes } : {}),
    items,
    index,
    ...(breaks.length ? { turnBreaks: breaks } : {}),
    ...(hasDurations ? { turnDurations: durations } : {}),
    ...(pageMeta ? { pageMeta } : {}),
  };
}

/**
 * Adds a page of earlier history (`sessions.history`) in front of what the
 * view shows. An item that straddles the page boundary (a long turn was cut)
 * becomes one item again.
 */
export function prependEvents(view: SessionView, events: SessionEvent[], startSeq: number): SessionView {
  const batch = createBatch();
  let earlier = emptyView(view.sessionId);
  batch.views.add(earlier);
  for (const event of events) {
    batch.currentSeq = event.seq;
    earlier = applyUpdateInternal(earlier, event.update, event.ts, String(event.seq), batch);
  }
  // Whatever was still streaming where the page ends is continued by the later items, or was cut off.
  earlier = settleAll(earlier, events[events.length - 1]?.ts ?? 0, batch);
  const joined = joinViews(earlier, view);
  // A status-only new turn has no clock yet. An older page can supply a start only
  // when native IDs prove it belongs to the same turn, not just another active one.
  const sameTurn = view.turnId !== undefined && view.turnId === earlier.turnId;
  const turnStartedAt = view.turnStartedAt ?? (view.turnActive && earlier.turnActive && sameTurn ? earlier.turnStartedAt : undefined);
  const out: SessionView = { ...joined, startSeq, ...(turnStartedAt !== undefined ? { turnStartedAt } : {}) };
  getCommittedMeta(out);
  return out;
}

/**
 * Shows a message the user just sent, before the host confirms it. `accepted`:
 * the host has it already, and only the agent's own copy is still to come.
 */
export function addOptimisticMessage(view: SessionView, clientMessageId: string, blocks: ContentBlock[], ts = Date.now(), accepted = false): SessionView {
  const id = `local-${clientMessageId}`;
  const current = get(view, id, "user");
  const base = current?.failed ? removeItem(view, id) : view;
  return upsert(base, { kind: "user", id, blocks, ts, pending: true,
    ...localMessagePosition(base), ...(accepted ? { accepted: true } : {}),
  }, createBatch(), base.items.length);
}

export function markMessageFailed(view: SessionView, clientMessageId: string, failureReason?: string, failureCode?: string): SessionView {
  const item = get(view, `local-${clientMessageId}`, "user");
  return item && item.pending
    ? upsert(view, {
        ...item,
        pending: false,
        failed: true,
        ...(failureReason ? { failureReason } : {}),
        ...(failureCode ? { failureCode } : {}),
      }, createBatch())
    : view;
}

export function markMessageAccepted(view: SessionView, clientMessageId: string): SessionView {
  const item = get(view, `local-${clientMessageId}`, "user");
  return item && item.pending && !item.accepted ? upsert(view, { ...item, accepted: true }, createBatch()) : view;
}

/**
 * Takes an item out of an earlier turn to put it in the running one. Where that turn ended stays
 * marked: if the item was the turn's last, the one before it is.
 */
function moveOut(view: SessionView, id: string, batch?: BatchState): SessionView {
  const at = view.index[id];
  const before = at !== undefined ? view.items[at - 1]?.id : undefined;
  const hadBreak = at !== undefined && Boolean(view.turnBreaks?.includes(id));
  const prevBreaks = view.turnBreaks;
  const prevDuration = at !== undefined ? view.turnDurations?.[id] : undefined;
  const prevDurations = view.turnDurations;
  const removed = removeItemInternal(view, id, batch);
  let next = removed;
  if (hadBreak && prevBreaks) {
    const turnBreaks = prevBreaks.flatMap((entry) => (entry !== id ? [entry] : before && !prevBreaks.includes(before) ? [before] : []));
    batch?.turnBreaks.add(turnBreaks);
    next = patchView(next, { turnBreaks }, batch);
  }
  if (prevDuration !== undefined && prevDurations) {
    const turnDurations = { ...prevDurations };
    delete turnDurations[id];
    if (before && turnDurations[before] === undefined) turnDurations[before] = prevDuration;
    batch?.turnDurations.add(turnDurations);
    next = patchView(next, { turnDurations }, batch);
  }
  return next;
}

function removeItemInternal(view: SessionView, id: string, batch?: BatchState): SessionView {
  const at = view.index[id];
  if (at === undefined) return view;
  const removedItem = view.items[at]!;
  const baseMeta = getActiveMeta(view, batch);
  const items = view.items.filter((_, i) => i !== at);
  const index: Record<string, number> = {};
  items.forEach((item, i) => {
    index[item.id] = i;
  });
  if (batch) {
    batch.items.add(items);
    batch.indexes.add(index);
    const streaming = baseMeta.streaming.size > 0 ? shiftIndexSetOnRemove(baseMeta.streaming, at) : new Set<number>();
    const subs = baseMeta.subs.size > 0 ? shiftIndexSetOnRemove(baseMeta.subs, at) : new Set<number>();
    const liveSubs = baseMeta.liveSubs.size > 0 ? shiftIndexSetOnRemove(baseMeta.liveSubs, at) : new Set<number>();
    const runningTools =
      baseMeta.runningTools.size > 0 ? shiftIndexSetOnRemove(baseMeta.runningTools, at) : new Set<number>();
    const meta: BatchItemsMeta = {
      streaming,
      ownedStreaming: true,
      subs,
      ownedSubs: true,
      liveSubs,
      ownedLiveSubs: true,
      runningTools,
      ownedRunningTools: true,
      subToolPaths: baseMeta.subToolPaths as Map<string, string>,
      ownedSubToolPaths: false,
      allToolIds: baseMeta.allToolIds,
      baseItems: view.items,
      minTouchedIdx: at,
    };
    batch.meta.set(items, meta);
    if (removedItem.kind === "tool") {
      if (removedItem.sub) {
        const subTools = getActiveMeta(removedItem.sub, batch).allToolIds;
        if (subTools.size > 0) {
          syncOwnerSubTools(meta, removedItem.id, subTools, EMPTY_STR_SET, items, index, batch);
        }
      }
      deleteAllToolIds(meta, [removedItem.id], items, index);
    }
    syncBatchMeta(items, meta);
  }
  return clearItemMetaFlags(patchView(view, { items, index }, batch), id, batch);
}

export function removeItem(view: SessionView, id: string): SessionView {
  return removeItemInternal(view, id, createBatch());
}

function parseEmbeddedItemSeq(id: string): number | undefined {
  const match = /^(?:user|turn-end|error|notice|driver|plan)-(\d+)$/.exec(id);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Slices a `SessionView` down to its latest `maxItems` timeline items for bounded snapshot
 * persistence while advancing `startSeq > 0` whenever earlier items were dropped, so cold-restored
 * views still recognize unloaded history and fetch earlier pages via `loadEarlier` on scroll-up.
 */
export function trimViewForSnapshot(view: SessionView, maxItems: number): SessionView {
  if (!view || !Array.isArray(view.items)) return view;
  const cap = Math.max(0, Math.trunc(maxItems));
  if (view.items.length <= cap) return view;

  const cutIdx = view.items.length - cap;
  const dropped = view.items.slice(0, cutIdx);
  const kept = cap > 0 ? view.items.slice(cutIdx) : [];
  const index: Record<string, number> = {};
  for (let i = 0; i < kept.length; i += 1) {
    index[kept[i]!.id] = i;
  }

  let maxDroppedLastSeq = 0;
  for (const item of dropped) {
    const tracked = itemSeqCache.get(item);
    const seq = tracked?.lastSeq ?? parseEmbeddedItemSeq(item.id);
    if (seq !== undefined && seq > maxDroppedLastSeq) maxDroppedLastSeq = seq;
  }
  let minKeptFirstSeq = Number.POSITIVE_INFINITY;
  for (const item of kept) {
    const tracked = itemSeqCache.get(item);
    const seq = tracked?.firstSeq ?? parseEmbeddedItemSeq(item.id);
    if (seq !== undefined && seq < minKeptFirstSeq) minKeptFirstSeq = seq;
  }

  let nextStartSeq = view.startSeq;
  if (Number.isFinite(minKeptFirstSeq) && maxDroppedLastSeq > 0) {
    nextStartSeq =
      maxDroppedLastSeq < minKeptFirstSeq
        ? Math.max(view.startSeq, maxDroppedLastSeq)
        : Math.max(view.startSeq, minKeptFirstSeq - 1);
  } else if (Number.isFinite(minKeptFirstSeq)) {
    nextStartSeq = Math.max(view.startSeq, minKeptFirstSeq - 1);
  } else if (maxDroppedLastSeq > 0) {
    nextStartSeq = Math.max(view.startSeq, maxDroppedLastSeq);
  } else if (view.lastSeq > view.startSeq) {
    const span = view.lastSeq - view.startSeq;
    const proportional = view.startSeq + Math.max(1, Math.floor((span * cutIdx) / view.items.length));
    nextStartSeq = Math.min(view.lastSeq, Math.max(1, proportional));
  }
  // Never leave `startSeq === 0` after dropping earlier items (`0` means "beginning of session loaded").
  if (nextStartSeq <= 0) {
    nextStartSeq = view.lastSeq > 0 ? Math.min(view.lastSeq, 1) : 1;
  }

  const turnBreaks = view.turnBreaks?.filter((id) => index[id] !== undefined);
  let turnDurations: Record<string, number> | undefined;
  if (view.turnDurations) {
    for (const [id, ms] of Object.entries(view.turnDurations)) {
      if (index[id] !== undefined) (turnDurations ??= {})[id] = ms;
    }
  }
  let turnModes: Record<string, string> | undefined;
  if (view.turnModes) {
    for (const [id, mode] of Object.entries(view.turnModes)) {
      if (index[id] !== undefined) (turnModes ??= {})[id] = mode;
    }
  }

  let pageMeta = view.pageMeta;
  if (pageMeta) {
    const filtered: SessionPageMeta = {};
    for (const item of kept) copyItemFlags(pageMeta, filtered, item.id);
    if (pageMeta.orphanMessageEnds) filtered.orphanMessageEnds = pageMeta.orphanMessageEnds;
    pageMeta = compactPageMeta(filtered);
  }

  const {
    turnBreaks: _tb,
    turnDurations: _td,
    turnModes: _tm,
    pageMeta: _pm,
    ...rest
  } = view;
  return {
    ...rest,
    startSeq: nextStartSeq,
    items: kept,
    index,
    ...(turnBreaks?.length ? { turnBreaks } : {}),
    ...(turnDurations ? { turnDurations } : {}),
    ...(turnModes ? { turnModes } : {}),
    ...(pageMeta ? { pageMeta } : {}),
  };
}

/**
 * An update's content replaces the call's, except that a result without diffs
 * (Claude's "The file has been updated.") keeps the diffs the call carried:
 * the change itself is what the reader wants to see.
 */
function keepDiffs<T extends { type: string }>(previous: T[], next: T[]): T[] {
  if (next.some((entry) => entry.type === "diff")) return next;
  const diffs = previous.filter((entry) => entry.type === "diff");
  return diffs.length ? [...diffs, ...next] : next;
}
