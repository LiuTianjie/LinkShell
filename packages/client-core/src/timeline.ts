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
export { asyncQuestionReply, questionReplies, answeredQuestions, type AsyncQuestion, type QuestionReply } from "@linkshell/wire";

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

export interface OrphanMessageEnd {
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
  return {
    sessionId,
    lastSeq: 0,
    startSeq: 0,
    items: [],
    index: {},
    permissions: [],
    config: [],
    commands: [],
    state: "idle",
    turnActive: false,
  };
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
  streaming: WeakMap<TimelineItem[], Set<number>>;
  subs: WeakMap<TimelineItem[], Set<number>>;
}

function createBatch(): BatchState {
  return {
    views: new WeakSet(),
    items: new WeakSet(),
    indexes: new WeakSet(),
    turnBreaks: new WeakSet(),
    turnDurations: new WeakSet(),
    pageMetas: new WeakSet(),
    metaRecords: new WeakSet(),
    streaming: new WeakMap(),
    subs: new WeakMap(),
  };
}

function rebuildBatchSets(batch: BatchState, items: TimelineItem[]): void {
  const streaming = new Set<number>();
  const subs = new Set<number>();
  for (let i = 0; i < items.length; i += 1) {
    const entry = items[i]!;
    if ((entry.kind === "agent" || entry.kind === "thought") && entry.streaming) streaming.add(i);
    if (entry.kind === "tool" && entry.sub) subs.add(i);
  }
  batch.streaming.set(items, streaming);
  batch.subs.set(items, subs);
}

function trackBatchItem(batch: BatchState, items: TimelineItem[], idx: number, item: TimelineItem): void {
  const streaming = batch.streaming.get(items);
  if (streaming) {
    if ((item.kind === "agent" || item.kind === "thought") && item.streaming) streaming.add(idx);
    else streaming.delete(idx);
  }
  const subs = batch.subs.get(items);
  if (subs) {
    if (item.kind === "tool" && item.sub) subs.add(idx);
    else subs.delete(idx);
  }
}

function mutableItems(view: SessionView, batch?: BatchState): TimelineItem[] {
  if (!batch) return view.items.slice();
  if (batch.items.has(view.items)) return view.items;
  const copy = view.items.slice();
  batch.items.add(copy);
  rebuildBatchSets(batch, copy);
  return copy;
}

function mutableIndex(view: SessionView, batch?: BatchState): Record<string, number> {
  if (!batch) return { ...view.index };
  if (batch.indexes.has(view.index)) return view.index;
  const copy = { ...view.index };
  batch.indexes.add(copy);
  return copy;
}

function patchView(view: SessionView, patch: Partial<SessionView>, batch?: BatchState): SessionView {
  if (batch && batch.views.has(view)) {
    Object.assign(view, patch);
    if ("pageMeta" in patch && patch.pageMeta === undefined) delete view.pageMeta;
    return view;
  }
  const next: SessionView = { ...view, ...patch };
  if ("pageMeta" in patch && patch.pageMeta === undefined) delete next.pageMeta;
  batch?.views.add(next);
  return next;
}

function upsert(view: SessionView, item: TimelineItem, batch?: BatchState, insertAt?: number): SessionView {
  const at = view.index[item.id];
  const items = mutableItems(view, batch);
  if (at !== undefined) {
    // Failure, acknowledgement, streamed chunks and a matching host echo update the same row.
    items[at] = item;
    if (batch) trackBatchItem(batch, items, at, item);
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
    if (batch) trackBatchItem(batch, items, pos, item);
  } else {
    items.splice(pos, 0, item);
    for (let i = pos; i < items.length; i++) index[items[i]!.id] = i;
    if (batch) rebuildBatchSets(batch, items);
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
  return upsert(view, item, undefined, pos);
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
  if (batch && batch.items.has(view.items)) {
    const active = batch.streaming.get(view.items);
    if (!active || active.size === 0) return view;
    for (const i of active) {
      const item = view.items[i]!;
      if ((item.kind === "agent" || item.kind === "thought") && item.streaming) {
        view.items[i] =
          item.kind === "thought"
            ? { ...item, streaming: false, endedTs: item.endedTs ?? ts }
            : { ...item, streaming: false, incomplete: true };
      }
    }
    active.clear();
    return view;
  }
  let items: TimelineItem[] | undefined;
  for (let i = 0; i < view.items.length; i += 1) {
    const item = view.items[i]!;
    if ((item.kind === "agent" || item.kind === "thought") && item.streaming) {
      items ??= mutableItems(view, batch);
      items[i] =
        item.kind === "thought"
          ? { ...item, streaming: false, endedTs: item.endedTs ?? ts }
          : { ...item, streaming: false, incomplete: true };
      batch?.streaming.get(items)?.delete(i);
    }
  }
  return items ? patchView(view, { items }, batch) : view;
}

/** Stops streaming inside every sub-agent timeline too (the whole turn ended). */
function settleAll(view: SessionView, ts: number, batch?: BatchState): SessionView {
  const settled = settleStreaming(view, ts, batch);
  if (batch && batch.items.has(settled.items)) {
    const subs = batch.subs.get(settled.items);
    if (!subs || subs.size === 0) return settled;
    for (const i of subs) {
      const item = settled.items[i]!;
      if (item.kind !== "tool" || !item.sub) continue;
      const sub = settleAll(item.sub, ts, batch);
      if (sub !== item.sub) {
        settled.items[i] = { ...item, sub };
      }
    }
    return settled;
  }
  let items: TimelineItem[] | undefined;
  for (let i = 0; i < settled.items.length; i += 1) {
    const item = settled.items[i]!;
    if (item.kind !== "tool" || !item.sub) continue;
    const sub = settleAll(item.sub, ts, batch);
    if (sub !== item.sub) {
      items ??= mutableItems(settled, batch);
      items[i] = { ...item, sub };
    }
  }
  return items ? patchView(settled, { items }, batch) : settled;
}

type ToolItem = Extract<TimelineItem, { kind: "tool" }>;

function reportedRunning(status: ToolCallStatus | undefined): boolean {
  return status === "in_progress" || status === "pending";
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
  let items: TimelineItem[] | undefined;
  for (let i = 0; i < view.items.length; i += 1) {
    const item = (items ?? view.items)[i]!;
    if (item.kind !== "tool" || !reportedRunning(item.status) || outlivesTurn(item)) continue;
    items ??= mutableItems(view, batch);
    const next = settledCall(item, ts);
    items[i] = next;
    if (batch) trackBatchItem(batch, items, i, next);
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

/** Routes a sub-agent's update into its spawning tool call's own timeline. */
function applyToChild(view: SessionView, parentId: string, update: SessionUpdate, ts: number, key: string, batch?: BatchState): SessionView {
  if (!get(view, parentId, "tool")) {
    for (const item of view.items) {
      if (item.kind !== "tool" || !item.sub || !findTool(item.sub, parentId)) continue;
      const nextSub = applyToChild(item.sub, parentId, update, ts, key, batch);
      return nextSub === item.sub ? view : upsert(view, { ...item, sub: nextSub }, batch);
    }
  }
  const parent: Extract<TimelineItem, { kind: "tool" }> = get(view, parentId, "tool") ?? {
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
  const inner = { ...update, parentToolCallId: undefined } as SessionUpdate;
  const baseSub = parent.sub ?? emptyView(view.sessionId);
  if (!parent.sub && batch) batch.views.add(baseSub);
  const sub = applyUpdateInternal(baseSub, inner, ts, key, batch);
  if (sub === parent.sub) return view;
  return upsert(view, { ...followOwnTimeline(parent, baseSub.turnActive, sub, ts), sub }, batch);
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
  if (own) return upsert(view, change(own), batch);
  for (const item of view.items) {
    if (item.kind !== "tool" || !item.sub || !findTool(item.sub, id)) continue;
    return upsert(view, { ...item, sub: withTool(item.sub, id, change, batch) }, batch);
  }
  return view;
}

/** The Claude app's end-of-turn box (its `wrap_up` tool): the recap, and what it asks. */
function isWrapUp(item: TimelineItem): boolean {
  return item.kind === "tool" && toolAction(item) === "wrap_up";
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
  if (!items.some((item) => item.kind === "plan" || isWrapUp(item))) return items;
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
    if (box || item.kind === "plan") {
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
  for (const item of view.items) {
    if (item.kind !== "tool" || !item.sub) continue;
    const found = findTool(item.sub, id);
    if (found) return found;
  }
  return undefined;
}

// ── reducer ──────────────────────────────────────────────────────────

export function applyUpdate(view: SessionView, update: SessionUpdate, ts: number, key: string): SessionView {
  return applyUpdateInternal(view, update, ts, key);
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
      const { endUnreported: _assumed, ...reportedBase } = base;
      let next = upsert(
        view,
        {
          ...reportedBase,
          ...(settled ? { endUnreported: true as const } : {}),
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
      if (update.removed) return removeItemInternal(view, id, batch);
      const earlier = get(view, id, "plan");
      const base = earlier && view.planId !== id ? moveOut(view, id, batch) : view;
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
      return patchView(next, { planId: id }, batch);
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
        settleStreaming(view, ts, batch),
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
      const next = patchView(
        view,
        {
          permissions,
          state: permissions.length > 0 ? "waiting" : view.turnActive ? "running" : view.state === "waiting" ? "idle" : view.state,
        },
        batch,
      );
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
    default:
      return view;
  }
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
  const next = applyUpdate(view, event.update, event.ts, String(event.seq));
  return next === view ? { ...view, lastSeq: event.seq } : { ...next, lastSeq: event.seq };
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
    return {
      ...later,
      phase: later.phase ?? earlier.phase,
      text: replaced ? later.text : earlier.text + later.text,
      attachments: attachments.length ? attachments : undefined,
      ts: earlier.ts,
    };
  }
  if (earlier.kind === "thought" && later.kind === "thought") {
    const replaced = hasMetaFlag(laterMeta, "replacedText", later.id);
    if (replaced || hasMetaFlag(earlierMeta, "replacedText", earlier.id)) {
      setOutMetaFlag(outMeta, "replacedText", later.id);
    }
    return { ...later, text: replaced ? later.text : earlier.text + later.text, ts: earlier.ts };
  }
  if (earlier.kind === "user" && later.kind === "user") {
    // Paging may discover that a locally failed delivery really did reach the host.
    if (later.pending || later.failed) return earlier;
    const blocks = mergeText([...earlier.blocks, ...later.blocks]);
    return { ...later, blocks, agentMessages: agentInboxMessages(blocks), ts: earlier.ts };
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
    return {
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
    };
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
    else if (item.kind === "plan") moved.set(item.id, items.at(-1)?.id);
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
    earlier = applyUpdateInternal(earlier, event.update, event.ts, String(event.seq), batch);
  }
  // Whatever was still streaming where the page ends is continued by the later items, or was cut off.
  earlier = settleAll(earlier, events[events.length - 1]?.ts ?? 0, batch);
  const joined = joinViews(earlier, view);
  // A status-only new turn has no clock yet. An older page can supply a start only
  // when native IDs prove it belongs to the same turn, not just another active one.
  const sameTurn = view.turnId !== undefined && view.turnId === earlier.turnId;
  const turnStartedAt = view.turnStartedAt ?? (view.turnActive && earlier.turnActive && sameTurn ? earlier.turnStartedAt : undefined);
  return { ...joined, startSeq, ...(turnStartedAt !== undefined ? { turnStartedAt } : {}) };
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
  }, undefined, base.items.length);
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
      })
    : view;
}

export function markMessageAccepted(view: SessionView, clientMessageId: string): SessionView {
  const item = get(view, `local-${clientMessageId}`, "user");
  return item && item.pending && !item.accepted ? upsert(view, { ...item, accepted: true }) : view;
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
  const items = view.items.filter((_, i) => i !== at);
  const index: Record<string, number> = {};
  items.forEach((item, i) => {
    index[item.id] = i;
  });
  if (batch) {
    batch.items.add(items);
    batch.indexes.add(index);
    rebuildBatchSets(batch, items);
  }
  return clearItemMetaFlags(patchView(view, { items, index }, batch), id, batch);
}

export function removeItem(view: SessionView, id: string): SessionView {
  return removeItemInternal(view, id);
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
