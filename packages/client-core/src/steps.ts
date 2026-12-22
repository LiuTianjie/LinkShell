import type { TimelineItem } from "./timeline.js";
import { changeStat } from "./line-diff.js";
import { changedPaths, fileName, formatElapsed, formatElapsedIn, isHiddenTool, toolAction, toolOutcome, toolPath, type ToolAction } from "./tool-labels.js";
import type { Locale } from "./i18n.js";
import { workflowIsLive } from "./workflows.js";

/**
 * Folding the agent's working steps.
 *
 * The Claude desktop app (our model for every agent) doesn't show every tool call as its own
 * block: the calls between two messages collapse to one sentence ("已编辑 2 个文件，已运行 11 个
 * 命令，已读取 3 个文件，以及另外 3 项操作"), one click from the detail. Messages, calls still
 * running, pictures, cards and dividers break the run and render in full. This module is the
 * platform-agnostic half of that: the mobile and web timelines share these rules; each renders
 * the rows its own way.
 */

/** A finished tool call or thought: the agent's work between messages. */
export type Step = Extract<TimelineItem, { kind: "tool" | "thought" }>;

/** Fewest finished steps in a row that fold into one summary line: one alone stays a plain row. */
export const MIN_FOLD = 2;

/** Parts of the summary sentence, one per kind of work. */
type PartKind =
  | "read" | "create" | "edit" | "command" | "search" | "find" | "web_search" | "fetch"
  | "agent" | "coordinate" | "todo" | "plan" | "memory" | "session" | "message" | "tool";

const PART_OF: Partial<Record<ToolAction, PartKind>> = {
  read: "read",
  list: "find",
  create: "create",
  edit: "edit",
  delete: "edit",
  move: "edit",
  memory: "memory",
  command: "command",
  search: "search",
  find: "find",
  web_search: "web_search",
  fetch: "fetch",
  agent: "agent",
  workflow: "agent",
  // Looking at, waiting on and writing to sub-agents (a Swarm Board read a thousand times): one part.
  agent_message: "coordinate",
  agent_wait: "coordinate",
  agent_list: "coordinate",
  agent_stop: "coordinate",
  agent_resume: "coordinate",
  todo: "todo",
  update_plan: "todo",
  plan: "plan",
  start_session: "session",
  session_message: "message",
};

/** Kinds that are about files: when they all touched one file, the sentence names it. */
const FILE_PARTS: PartKind[] = ["read", "create", "edit"];
const FILE_VERBS: Partial<Record<PartKind, Record<Locale, string>>> = {
  read: { zh: "读取", en: "read", ja: "読み取り" },
  create: { zh: "创建", en: "created", ja: "作成" },
  edit: { zh: "编辑", en: "edited", ja: "編集" },
};

interface Part {
  kind: PartKind;
  /** What it counts, deduplicated (a file read twice is one file). */
  keys: Set<string>;
  /** The steps it covers. */
  steps: number;
  /** Where in the run it first appeared. */
  first: number;
}

export interface StepTally {
  parts: Part[];
  thoughts: number;
  steps: number;
  failed: number;
  failedAgents: number;
  /** Interrupted or declined. */
  stopped: number;
  added: number;
  removed: number;
  /** The one file every file step touched, when there was exactly one. */
  file?: string;
}

function keyOf(step: Extract<Step, { kind: "tool" }>, kind: PartKind): string[] {
  switch (kind) {
    case "read":
    case "create":
    case "edit":
    case "memory": {
      const paths = changedPaths(step);
      if (paths.length) return paths;
      const path = toolPath(step);
      return [path ?? step.id];
    }
    case "fetch": {
      const url = (step.rawInput as { url?: unknown } | undefined)?.url;
      return [typeof url === "string" ? url : step.id];
    }
    case "message": {
      const to = (step.rawInput as { session_id?: unknown } | undefined)?.session_id;
      return [typeof to === "string" ? to : step.id];
    }
    default:
      return [step.id];
  }
}

export function tallySteps(steps: Step[]): StepTally {
  const parts = new Map<PartKind, Part>();
  const t: StepTally = { parts: [], thoughts: 0, steps: steps.length, failed: 0, failedAgents: 0, stopped: 0, added: 0, removed: 0 };
  steps.forEach((step, index) => {
    if (step.kind === "thought") {
      t.thoughts += 1;
      return;
    }
    const outcome = toolOutcome(step);
    const subagent = step.detail?.type === "subagent" && step.detail.action === "spawn" ? step.detail : undefined;
    const failed = subagent
      ? (subagent.workflow?.state ?? subagent.state) === "failed" || outcome === "failed" || !!subagent.workflow?.agents?.some((agent) => agent.state === "failed")
      : outcome === "failed";
    if (failed) {
      t.failed += 1;
      if (subagent) t.failedAgents += 1;
    } else if (outcome === "declined" || outcome === "stopped" || (subagent && (subagent.workflow?.state ?? subagent.state) === "stopped")) t.stopped += 1;
    const kind = PART_OF[toolAction(step)] ?? "tool";
    const part = parts.get(kind) ?? { kind, keys: new Set<string>(), steps: 0, first: index };
    for (const key of keyOf(step, kind)) part.keys.add(key);
    part.steps += 1;
    parts.set(kind, part);
    for (const entry of step.content) {
      if (entry.type !== "diff" && entry.type !== "patch") continue;
      const stat = changeStat(entry);
      t.added += stat.added;
      t.removed += stat.removed;
    }
  });
  // Unclassified work goes last; everything else in the order it first happened.
  t.parts = [...parts.values()].sort((a, b) => (a.kind === "tool" ? 1 : 0) - (b.kind === "tool" ? 1 : 0) || a.first - b.first);
  const files = new Set(t.parts.filter((part) => FILE_PARTS.includes(part.kind)).flatMap((part) => [...part.keys]));
  const fileSteps = steps.filter((step): step is Extract<Step, { kind: "tool" }> => step.kind === "tool" && FILE_PARTS.includes(PART_OF[toolAction(step)] ?? "tool"));
  // Only a file every step named for certain: a step without a path is keyed by its own id.
  if (files.size === 1 && fileSteps.every((step) => !!toolPath(step) || changedPaths(step).length > 0)) t.file = [...files][0];
  return t;
}

/** How much work a part stands for: what it counts, or its steps where it counts nothing. */
function amount(part: Part): number {
  return part.kind === "search" || part.kind === "find" || part.kind === "todo" || part.kind === "plan" || part.kind === "coordinate" ? part.steps : part.keys.size;
}

/** en/ja wording of each part; Chinese is `phraseZh`, the source the rest follow. */
const PHRASES: Record<PartKind, Record<"en" | "ja", (n: number, steps: number) => string>> = {
  read: { en: (n) => `Read ${n} file${n === 1 ? "" : "s"}`, ja: (n) => `${n} 個のファイルを読み取り` },
  create: { en: (n) => `Created ${n} file${n === 1 ? "" : "s"}`, ja: (n) => `${n} 個のファイルを作成` },
  edit: { en: (n) => `Edited ${n} file${n === 1 ? "" : "s"}`, ja: (n) => `${n} 個のファイルを編集` },
  command: { en: (n) => `Ran ${n} command${n === 1 ? "" : "s"}`, ja: (n) => `${n} 個のコマンドを実行` },
  search: { en: () => "Searched code", ja: () => "コードを検索" },
  find: { en: () => "Searched files", ja: () => "ファイルを検索" },
  web_search: { en: (_n, steps) => (steps > 1 ? `Searched the web ${steps} times` : "Searched the web"), ja: (_n, steps) => (steps > 1 ? `ウェブを ${steps} 回検索` : "ウェブを検索") },
  fetch: { en: (n) => `Fetched ${n} page${n === 1 ? "" : "s"}`, ja: (n) => `${n} 件のページを取得` },
  agent: { en: (n) => `Ran ${n} agent${n === 1 ? "" : "s"}`, ja: (n) => `${n} 個のエージェントを実行` },
  coordinate: { en: (n) => `Coordinated agents ${n} time${n === 1 ? "" : "s"}`, ja: (n) => `エージェントと ${n} 回やり取り` },
  todo: { en: () => "Updated the to-do list", ja: () => "ToDo を更新" },
  plan: { en: () => "Proposed a plan", ja: () => "計画を提案" },
  memory: { en: (n) => `Saved ${n} memor${n === 1 ? "y" : "ies"}`, ja: (n) => `${n} 件のメモリを保存` },
  session: { en: (n) => `Started ${n} session${n === 1 ? "" : "s"}`, ja: (n) => `${n} 個のセッションを開始` },
  message: { en: (n) => `Messaged ${n} other session${n === 1 ? "" : "s"}`, ja: (n) => `ほかの ${n} 個のセッションにメッセージ` },
  tool: { en: (n) => `Used ${n} tool${n === 1 ? "" : "s"}`, ja: (n) => `${n} 個のツールを使用` },
};

function phrase(part: Part, locale: Locale = "zh"): string {
  if (locale !== "zh") return PHRASES[part.kind][locale](amount(part), part.steps);
  return phraseZh(part);
}

function phraseZh(part: Part): string {
  const n = amount(part);
  switch (part.kind) {
    case "read":
      return `已读取 ${n} 个文件`;
    case "create":
      return `已创建 ${n} 个文件`;
    case "edit":
      return `已编辑 ${n} 个文件`;
    case "command":
      return `已运行 ${n} 个命令`;
    case "search":
      return "已搜索代码";
    case "find":
      return "已搜索文件";
    case "web_search":
      return part.steps > 1 ? `已搜索网页 ${part.steps} 次` : "已搜索网页";
    case "fetch":
      return `已获取 ${n} 个页面`;
    case "agent":
      return `已运行 ${n} 个智能体`;
    case "coordinate":
      return `已协调智能体 ${n} 次`;
    case "todo":
      return "已更新待办事项";
    case "plan":
      return "提出了一个计划";
    case "memory":
      return `已保存 ${n} 条记忆`;
    case "session":
      return `已启动 ${n} 个会话`;
    case "message":
      return `发送消息给另外 ${n} 个会话`;
    case "tool":
      return `已使用 ${n} 个工具`;
  }
}

/** Most parts shown before the rest are counted as "以及另外 N 项操作". */
const SHOWN_PARTS = 3;

/**
 * "已编辑 2 个文件，已运行 11 个命令，已读取 3 个文件，以及另外 3 项操作": each kind of work in
 * the order it first happened, unclassified last. Five parts or more show the first three.
 */
export function describeSteps(t: StepTally, locale: Locale = "zh"): string {
  const sentence: { text: string; amount: number }[] = [];
  let merged = false;
  for (const part of t.parts) {
    if (t.file && FILE_PARTS.includes(part.kind)) {
      // Everything done to files was done to one: "已编辑并读取 foo.ts".
      if (merged) continue;
      merged = true;
      const verbs = t.parts.filter((other) => FILE_PARTS.includes(other.kind)).map((other) => FILE_VERBS[other.kind]![locale]);
      const name = fileName(t.file);
      sentence.push({
        text: locale === "en" ? `${capitalize(verbs.join(" and "))} ${name}` : locale === "ja" ? `${name} を${verbs.join("・")}` : `已${verbs.join("并")} ${name}`,
        amount: 1,
      });
      continue;
    }
    sentence.push({ text: phrase(part, locale), amount: amount(part) });
  }
  const comma = locale === "en" ? ", " : locale === "ja" ? "、" : "，";
  // One English sentence: only its first part starts with a capital.
  if (locale === "en") sentence.forEach((part, index) => { if (index > 0) part.text = part.text[0]!.toLowerCase() + part.text.slice(1); });
  if (sentence.length === 0) {
    if (t.thoughts) return locale === "en" ? `Thought ${t.thoughts} time${t.thoughts === 1 ? "" : "s"}` : locale === "ja" ? `${t.thoughts} 回思考` : `已思考 ${t.thoughts} 次`;
    return locale === "en" ? `${t.steps} step${t.steps === 1 ? "" : "s"}` : locale === "ja" ? `${t.steps} ステップ` : `${t.steps} 个步骤`;
  }
  if (sentence.length < SHOWN_PARTS + 2) return sentence.map((part) => part.text).join(comma);
  const rest = sentence.slice(SHOWN_PARTS).reduce((sum, part) => sum + part.amount, 0);
  const more = locale === "en" ? `and ${rest} more` : locale === "ja" ? `ほか ${rest} 件` : `以及另外 ${rest} 项操作`;
  return [...sentence.slice(0, SHOWN_PARTS).map((part) => part.text), more].join(comma);
}

function capitalize(text: string): string {
  return text ? text[0]!.toUpperCase() + text.slice(1) : text;
}

/** Tool attempts stay distinct from an agent that could not finish its work. */
export function describeFailures(t: StepTally, locale: Locale = "zh"): string | undefined {
  const tools = t.failed - t.failedAgents;
  const words = {
    zh: [tools ? `${tools} 次工具未成功` : "", t.failedAgents ? `${t.failedAgents} 个智能体失败` : "", t.stopped ? `${t.stopped} 项已停止` : ""],
    en: [tools ? `${tools} tool call${tools === 1 ? "" : "s"} didn't succeed` : "", t.failedAgents ? `${t.failedAgents} agent${t.failedAgents === 1 ? "" : "s"} failed` : "", t.stopped ? `${t.stopped} stopped` : ""],
    ja: [tools ? `ツール ${tools} 件が未成功` : "", t.failedAgents ? `エージェント ${t.failedAgents} 件が失敗` : "", t.stopped ? `${t.stopped} 件を停止` : ""],
  }[locale].filter(Boolean);
  if (!words.length) return undefined;
  return locale === "en" ? ` (${words.join(", ")})` : locale === "ja" ? `（${words.join("、")}）` : `（${words.join("，")}）`;
}

/** A sub-agent's call is done when its agent is: the launch returning doesn't say so. */
function agentFinished(item: Extract<TimelineItem, { kind: "tool" }>): boolean {
  const detail = item.detail;
  if (detail?.type !== "subagent" || detail.action !== "spawn") return true;
  const workflow = detail.workflow;
  if (workflow) return !!workflow.state && !workflowIsLive(workflow);
  const state = detail.state;
  if (state) return state === "completed" || state === "failed" || state === "stopped";
  // A launch that failed started no agent.
  if (item.status === "failed") return true;
  // Without a reported outcome the agent stays in view: a launch returning (Codex, a background
  // Claude agent) doesn't mean the agent is done.
  return false;
}

/**
 * Items the conversation doesn't draw. The agent's thinking: the Claude app shows it only when
 * asked to and Codex never does; while the agent thinks, the live row under the turn says so (and
 * gives the thought's title). And calls whose card already shows what they did (the plan's).
 */
export function isHiddenItem(item: TimelineItem): boolean {
  return item.kind === "thought" || isHiddenTool(item) || isBareEnd(item);
}

/**
 * The end of a call whose beginning is in a page not loaded yet (a background task finishing long
 * after it started): nothing to show until that page is, when the two become one call again.
 */
function isBareEnd(item: TimelineItem): boolean {
  return item.kind === "tool" && item.title === "Tool" && !item.detail && item.content.length === 0 && !item.output && !item.sub && item.status !== "in_progress";
}

/** Items that stand apart from the work: dividers and cards that close a turn. */
export function isMarker(item: TimelineItem): boolean {
  if (item.kind !== "tool") return false;
  const action = toolAction(item);
  return action === "compaction" || action === "chapter" || action === "wrap_up";
}

/** Finished tool calls and thoughts that fold; messages, live work, markers and generated pictures don't. */
export function isStep(item: TimelineItem): item is Step {
  if (item.kind === "thought") return !item.streaming;
  if (item.kind !== "tool") return false;
  if (isMarker(item)) return false;
  // A session it started or proposed is a card of its own, as the Claude app shows it: one to open or start.
  if (toolAction(item) === "start_session") return false;
  // Screenshots and generated images are results worth seeing, not plumbing; reading an existing
  // image file (`imageView` / `Read`) is ordinary inspection work and joins the run.
  if (toolAction(item) !== "read" && item.content.some((entry) => entry.type === "content" && entry.content.type === "image")) return false;
  if (item.detail?.type === "subagent" && item.detail.action === "spawn") return agentFinished(item);
  return item.status === "completed" || item.status === "failed";
}

export type StepRow =
  | { type: "item"; item: TimelineItem }
  | { type: "steps"; key: string; steps: Step[] };

/**
 * Fold runs of ≥ MIN_FOLD consecutive finished steps into one `steps` row;
 * everything else, and shorter runs, stay as `item` rows in order. A run that
 * is still open (its summary key is in `open`) is emitted as the summary plus
 * its individual steps, so the detail shows in place. Items with no row of
 * their own (`isHiddenItem`) are left out and don't break a run.
 */
export function foldStepRuns(items: TimelineItem[], open: ReadonlySet<string>): StepRow[] {
  const rows: StepRow[] = [];
  let run: Step[] = [];
  const flush = () => {
    if (run.length >= MIN_FOLD) {
      const key = `steps-${run[0]!.id}`;
      rows.push({ type: "steps", key, steps: run });
      if (open.has(key)) for (const step of run) rows.push({ type: "item", item: step });
    } else {
      for (const step of run) rows.push({ type: "item", item: step });
    }
    run = [];
  };
  for (const item of items) {
    if (isHiddenItem(item)) continue;
    if (isStep(item)) {
      run.push(item);
      continue;
    }
    flush();
    rows.push({ type: "item", item });
  }
  flush();
  return rows;
}

const MAX_TURN_DURATION_MS = 24 * 60 * 60 * 1000;
/** Expanding a small work block (≤ 5 tool calls, no intermediate commentary) shows every step directly in one click. */
const DIRECT_EXPAND_MAX_STEPS = 5;

export type TurnTimelineRow =
  | { type: "item"; item: TimelineItem; nested?: boolean }
  | { type: "steps"; key: string; steps: Step[]; nested?: boolean }
  | {
      type: "work";
      key: string;
      /** All visible items folded into this completed turn's pre-answer work (commentaries, tools, permission results). */
      items: TimelineItem[];
      /** Finished tool steps inside `items`, used for diff stats, failure badges, and fallback summaries. */
      steps: Step[];
      /** Wall-clock duration of the turn in ms when reliable (>= 1000ms and < 24h). */
      durationMs?: number;
    };

export interface FoldTurnOptions {
  agent?: string;
  turnBreaks?: readonly string[];
  turnDurations?: Readonly<Record<string, number>>;
  turnActive?: boolean;
  /** Pagination seams: turns and step runs do not fold across a seam so rows stay anchored on prepend. */
  seams?: ReadonlySet<string>;
}

export interface TurnWorkSummary {
  label: string;
  tally: StepTally;
  /** Shown on the collapsed line only when a sub-agent actually failed; ordinary tool exits stay quiet inside. */
  agentFailureNote?: string;
}

/** One calm line for a finished turn's collapsed work: "用时 13 分 52 秒", or the step summary when duration isn't known. */
export function describeTurnWork(steps: Step[], durationMs?: number, locale: Locale = "zh"): TurnWorkSummary {
  const tally = tallySteps(steps);
  const validDuration = typeof durationMs === "number" && durationMs >= 1000 && durationMs < MAX_TURN_DURATION_MS;
  const took = validDuration
    ? { zh: `用时 ${formatElapsed(durationMs)}`, en: `Took ${formatElapsedIn(durationMs, "en")}`, ja: `所要 ${formatElapsedIn(durationMs, "ja")}` }[locale]
    : undefined;
  const label = took ?? (steps.length ? describeSteps(tally, locale) : { zh: "工作过程", en: "Work", ja: "作業内容" }[locale]);
  const n = tally.failedAgents;
  const agentFailureNote = n > 0
    ? { zh: `（${n} 个智能体失败）`, en: ` (${n} agent${n === 1 ? "" : "s"} failed)`, ja: `（エージェント ${n} 件が失敗）` }[locale]
    : undefined;
  return { label, tally, agentFailureNote };
}

function isVisibleAgentMessage(item: TimelineItem): item is Extract<TimelineItem, { kind: "agent" }> {
  return item.kind === "agent" && (item.text.trim().length > 0 || Boolean(item.attachments?.length));
}

function isTurnTrailingCard(item: TimelineItem): boolean {
  if (item.kind === "plan" || item.kind === "driver" || item.kind === "turn-end") return true;
  if (item.kind !== "tool") return false;
  const action = toolAction(item);
  return action === "wrap_up" || action === "start_session";
}

/** Items that must stay visible outside a collapsed work block: errors, notices, dividers, live tools, generated pictures. */
function isWorkBarrier(item: TimelineItem): boolean {
  if (item.kind === "agent") return !isVisibleAgentMessage(item) || item.streaming;
  if (item.kind === "permission-result") return false;
  if (item.kind === "tool") return !isStep(item);
  return true;
}

function emitStepRuns(items: TimelineItem[], open: ReadonlySet<string>, nested: boolean, out: TurnTimelineRow[]): void {
  let run: Step[] = [];
  const flush = () => {
    if (run.length >= MIN_FOLD) {
      const key = `steps-${run[0]!.id}`;
      out.push(nested ? { type: "steps", key, steps: run, nested: true } : { type: "steps", key, steps: run });
      if (open.has(key)) {
        for (const step of run) out.push({ type: "item", item: step, nested: true });
      }
    } else {
      for (const step of run) out.push(nested ? { type: "item", item: step, nested: true } : { type: "item", item: step });
    }
    run = [];
  };
  for (const item of items) {
    if (isHiddenItem(item)) continue;
    if (isStep(item)) {
      run.push(item);
      continue;
    }
    flush();
    out.push(nested ? { type: "item", item, nested: true } : { type: "item", item });
  }
  flush();
}

function resolveTurnDuration(
  rawSegment: TimelineItem[],
  visibleSegment: TimelineItem[],
  finalAnswer: Extract<TimelineItem, { kind: "agent" }>,
  steps: Step[],
  turnDurations?: Readonly<Record<string, number>>,
): number | undefined {
  if (turnDurations) {
    // Check the final answer and any turn-break item within this segment (e.g. a trailing plan/wrap_up).
    for (let i = visibleSegment.length - 1; i >= 0; i -= 1) {
      const recorded = turnDurations[visibleSegment[i]!.id];
      if (recorded !== undefined && recorded >= 1000 && recorded < MAX_TURN_DURATION_MS) return recorded;
    }
    for (let i = rawSegment.length - 1; i >= 0; i -= 1) {
      const recorded = turnDurations[rawSegment[i]!.id];
      if (recorded !== undefined && recorded >= 1000 && recorded < MAX_TURN_DURATION_MS) return recorded;
    }
  }
  let firstTs: number | undefined;
  for (const item of rawSegment) {
    if (item.ts > 0 && (firstTs === undefined || item.ts < firstTs)) firstTs = item.ts;
  }
  if (firstTs === undefined) return undefined;
  if (finalAnswer.ts > firstTs) {
    const ms = finalAnswer.ts - firstTs;
    if (ms >= 1000 && ms < MAX_TURN_DURATION_MS) return ms;
  }
  let lastEnd = 0;
  for (const step of steps) {
    const end = step.endedTs ?? step.ts;
    if (end > lastEnd) lastEnd = end;
  }
  if (lastEnd > firstTs) {
    const ms = lastEnd - firstTs;
    if (ms >= 1000 && ms < MAX_TURN_DURATION_MS) return ms;
  }
  return undefined;
}

/** A generated result stays accessible even when the surrounding work is collapsed. */
function isResultImage(item: TimelineItem): boolean {
  return item.kind === "tool" && item.status === "completed" && toolAction(item) !== "read" &&
    item.content.some((entry) => entry.type === "content" && entry.content.type === "image");
}

function findLastAgent(
  items: readonly TimelineItem[],
  predicate: (it: Extract<TimelineItem, { kind: "agent" }>) => boolean,
): Extract<TimelineItem, { kind: "agent" }> | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i]!;
    if (it.kind === "agent" && predicate(it)) return it;
  }
  return undefined;
}

/** Retain answer text (including partial answers and unclassified older messages), approvals and errors in order. */
function nativeTurnRows(items: TimelineItem[], raw: TimelineItem[], active: boolean, options: FoldTurnOptions, open: ReadonlySet<string>, out: TurnTimelineRow[]): void {
  const codex = options.agent === "codex";
  const interrupted = items.some((it) => it.kind === "turn-end" && it.stopReason !== "end_turn");
  const isFinalCandidate = (it: Extract<TimelineItem, { kind: "agent" }>): boolean =>
    isVisibleAgentMessage(it) && (!codex || interrupted || !it.incomplete);
  const final =
    findLastAgent(items, (it) => isFinalCandidate(it) && it.phase === "final_answer") ??
    (!active
      ? findLastAgent(items, (it) => isFinalCandidate(it) && !it.phase)
      : undefined);
  const rawFinalIdx = final ? items.indexOf(final) : -1;
  // Drop uncommitted stream drafts superseded by a completed final reply in historical Codex event logs.
  const effectiveItems =
    codex && !active && !interrupted && rawFinalIdx > 0
      ? items.filter(
          (it, idx) =>
            !(
              idx < rawFinalIdx &&
              it.kind === "agent" &&
              it.incomplete &&
              !it.questions?.length &&
              !it.attachments?.length
            ),
        )
      : items;
  const finalIdx = final ? effectiveItems.indexOf(final) : -1;
  const fold = codex && !interrupted && (final?.phase === "final_answer" || (!active && (!!final || effectiveItems.some(isResultImage))));
  const lastWork =
    final && finalIdx > 0
      ? (() => {
          for (let i = finalIdx - 1; i >= 0; i -= 1) {
            if (isNativeWork(effectiveItems[i]!, i)) return effectiveItems[i];
          }
          return undefined;
        })()
      : undefined;
  let group: TimelineItem[] = [];
  const flush = () => {
    if (!group.length) return;
    const work = group.filter((it) => !isResultImage(it));
    const steps = work.filter((it): it is Step => it.kind === "tool");
    if (fold && work.length) {
      const key = `work-${work[0]!.id}`;
      const durationMs = final && !active && lastWork && work.includes(lastWork)
        ? resolveTurnDuration(raw, effectiveItems, final, steps, options.turnDurations) : undefined;
      out.push({ type: "work", key, items: work, steps, durationMs });
      // Expanded history keeps the original position of result images; don't show them twice.
      if (open.has(key) && (group.length > DIRECT_EXPAND_MAX_STEPS || group.some(it => it.kind === "agent"))) {
        emitStepRuns(group, open, true, out);
      } else {
        for (const item of group) if (open.has(key) || isResultImage(item)) out.push({ type: "item", item, nested: !isResultImage(item) });
      }
    } else if (!codex && group.length >= MIN_FOLD && steps.length === group.length) {
      const key = `steps-${group[0]!.id}`;
      out.push({ type: "steps", key, steps });
      if (open.has(key)) for (const item of group) out.push({ type: "item", item, nested: true });
    } else emitStepRuns(group, open, false, out);
    group = [];
  };
  function isNativeWork(item: TimelineItem, idx: number): boolean {
    return (
      (item.kind === "tool" && toolAction(item) === "compaction" && item.status === "completed") ||
      isStep(item) ||
      (fold &&
        ((item.kind === "agent" &&
          !item.streaming &&
          !item.questions?.length &&
          !item.attachments?.length &&
          (item.phase === "commentary" || (finalIdx >= 0 && idx < finalIdx && item.phase !== "partial_answer"))) ||
          item.kind === "permission-result"))
    );
  }
  for (let i = 0; i < effectiveItems.length; i += 1) {
    const item = effectiveItems[i]!;
    if (isNativeWork(item, i) || (fold && isResultImage(item))) {
      group.push(item);
      continue;
    }
    flush();
    out.push({ type: "item", item });
  }
  flush();
}

/**
 * Mainstream finished-turn folding across every agent (Codex, Claude, ACP):
 * - While a turn is running (`turnActive`), live commentary and tools remain visible (with
 *   consecutive finished runs of ≥ MIN_FOLD compacted via `foldStepRuns`).
 * - Once a turn finishes and ends with a concluding agent answer, all pre-answer work in that
 *   turn (intermediate commentary messages, finished tool calls, and resolved permission rows)
 *   collapses into one quiet `work` row right above the final answer. Errors, notices, live tools,
 *   generated images, plans, and end-of-turn cards stay outside so nothing critical is ever hidden.
 */
interface CachedFinishedTurn {
  raw: TimelineItem[];
  agent: string | undefined;
  open: ReadonlySet<string>;
  durationValue: number | undefined;
  rows: TurnTimelineRow[];
}

const finishedTurnCache = new WeakMap<TimelineItem, CachedFinishedTurn>();

function finishedTurnDurationKey(raw: readonly TimelineItem[], durations: Readonly<Record<string, number>> | undefined): number | undefined {
  if (!durations) return undefined;
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    const val = durations[raw[i]!.id];
    if (val !== undefined) return val;
  }
  return undefined;
}

export function foldTurnTimeline(
  items: TimelineItem[],
  open: ReadonlySet<string>,
  options: FoldTurnOptions = {},
): TurnTimelineRow[] {
  const ends = new Set(options.turnBreaks);
  const seams = options.seams;

  interface Segment {
    raw: TimelineItem[];
    closedByBreak: boolean;
  }

  const parts: ({ kind: "user"; item: TimelineItem } | { kind: "turn"; segment: Segment })[] = [];
  let current: TimelineItem[] = [];
  const flushSegment = (closedByBreak: boolean) => {
    if (current.length === 0) return;
    parts.push({ kind: "turn", segment: { raw: current, closedByBreak } });
    current = [];
  };

  for (const item of items) {
    if (seams?.has(item.id)) flushSegment(false);
    if (item.kind === "user") {
      flushSegment(false);
      parts.push({ kind: "user", item });
      continue;
    }
    current.push(item);
    if (ends.has(item.id) || item.kind === "turn-end") {
      flushSegment(true);
    }
  }
  flushSegment(false);

  // Find the last non-user turn segment so only an unclosed trailing turn is treated as active.
  let lastTurnPartIdx = -1;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (parts[i]!.kind === "turn") {
      lastTurnPartIdx = i;
      break;
    }
  }

  const out: TurnTimelineRow[] = [];

  for (let p = 0; p < parts.length; p += 1) {
    const part = parts[p]!;
    if (part.kind === "user") {
      out.push({ type: "item", item: part.item });
      continue;
    }

    const { raw, closedByBreak } = part.segment;
    const isActiveTurn = Boolean(options.turnActive) && p === lastTurnPartIdx && !closedByBreak;

    // Cache completed historical turn segments keyed by their first item reference so 60 Hz
    // streaming only re-folds the active tail turn and keeps stable `work`/`steps` row identities.
    const firstRaw = raw[0];
    const durationValue = !isActiveTurn ? finishedTurnDurationKey(raw, options.turnDurations) : undefined;
    if (!isActiveTurn && firstRaw) {
      const cached = finishedTurnCache.get(firstRaw);
      if (
        cached &&
        cached.agent === options.agent &&
        cached.open === open &&
        cached.durationValue === durationValue &&
        cached.raw.length === raw.length &&
        cached.raw.every((it, idx) => it === raw[idx])
      ) {
        for (const r of cached.rows) out.push(r);
        continue;
      }
    }

    const visibleItems = raw.filter((item) => {
      if (isHiddenItem(item)) return false;
      if (item.kind === "agent" && !isVisibleAgentMessage(item)) return false;
      if (item.kind === "turn-end" && item.stopReason === "end_turn") return false;
      return true;
    });
    if (visibleItems.length === 0) {
      if (!isActiveTurn && firstRaw) {
        finishedTurnCache.set(firstRaw, { raw, agent: options.agent, open, durationValue, rows: [] });
      }
      continue;
    }

    const segmentStart = out.length;
    if (options.agent === "codex" || options.agent === "claude") {
      nativeTurnRows(visibleItems, raw, isActiveTurn, options, open, out);
      if (!isActiveTurn && firstRaw) {
        finishedTurnCache.set(firstRaw, { raw, agent: options.agent, open, durationValue, rows: out.slice(segmentStart) });
      }
      continue;
    }
    if (isActiveTurn) {
      emitStepRuns(visibleItems, open, false, out);
      continue;
    }

    // Locate the concluding agent reply (skipping trailing plan / wrap_up / start_session cards).
    let tailIdx = visibleItems.length - 1;
    while (tailIdx >= 0 && isTurnTrailingCard(visibleItems[tailIdx]!)) tailIdx -= 1;
    const finalCandidate = tailIdx >= 0 ? visibleItems[tailIdx] : undefined;
    if (!finalCandidate || !isVisibleAgentMessage(finalCandidate) || finalCandidate.streaming) {
      emitStepRuns(visibleItems, open, false, out);
      if (firstRaw) {
        finishedTurnCache.set(firstRaw, { raw, agent: options.agent, open, durationValue, rows: out.slice(segmentStart) });
      }
      continue;
    }

    // Find the last finished tool step strictly before the concluding reply.
    let lastToolIdx = -1;
    for (let i = tailIdx - 1; i >= 0; i -= 1) {
      const candidate = visibleItems[i]!;
      if (candidate.kind === "tool" && isStep(candidate)) {
        lastToolIdx = i;
        break;
      }
    }
    if (lastToolIdx < 0) {
      emitStepRuns(visibleItems, open, false, out);
      if (firstRaw) {
        finishedTurnCache.set(firstRaw, { raw, agent: options.agent, open, durationValue, rows: out.slice(segmentStart) });
      }
      continue;
    }

    const prefix = visibleItems.slice(0, lastToolIdx + 1);
    const suffix = visibleItems.slice(lastToolIdx + 1);

    // Split the pre-answer prefix around hard barriers (errors, notices, generated images, live tools).
    const chunks: ({ barrier: true; item: TimelineItem } | { barrier: false; items: TimelineItem[] })[] = [];
    let buf: TimelineItem[] = [];
    const flushBuf = () => {
      if (buf.length === 0) return;
      chunks.push({ barrier: false, items: buf });
      buf = [];
    };
    for (const item of prefix) {
      if (isWorkBarrier(item)) {
        flushBuf();
        chunks.push({ barrier: true, item });
      } else {
        buf.push(item);
      }
    }
    flushBuf();

    // Attach the turn's wall-clock duration to the last work chunk (right above the final answer).
    let lastWorkChunkIdx = -1;
    for (let c = chunks.length - 1; c >= 0; c -= 1) {
      const chunk = chunks[c]!;
      if (!chunk.barrier && chunk.items.some((it) => it.kind === "tool" && isStep(it))) {
        lastWorkChunkIdx = c;
        break;
      }
    }

    for (let c = 0; c < chunks.length; c += 1) {
      const chunk = chunks[c]!;
      if (chunk.barrier) {
        out.push({ type: "item", item: chunk.item });
        continue;
      }
      const steps = chunk.items.filter(isStep);
      if (steps.length === 0) {
        for (const item of chunk.items) out.push({ type: "item", item });
        continue;
      }
      const key = `work-${chunk.items[0]!.id}`;
      const durationMs =
        c === lastWorkChunkIdx
          ? resolveTurnDuration(raw, visibleItems, finalCandidate, steps, options.turnDurations)
          : undefined;
      out.push({
        type: "work",
        key,
        items: chunk.items,
        steps,
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
      if (open.has(key)) {
        const hasCommentary = chunk.items.some((it) => it.kind === "agent");
        if (!hasCommentary && steps.length <= DIRECT_EXPAND_MAX_STEPS) {
          for (const item of chunk.items) out.push({ type: "item", item, nested: true });
        } else {
          emitStepRuns(chunk.items, open, true, out);
        }
      }
    }

    for (const item of suffix) out.push({ type: "item", item });
    if (firstRaw) {
      finishedTurnCache.set(firstRaw, { raw, agent: options.agent, open, durationValue, rows: out.slice(segmentStart) });
    }
  }

  return out;
}
