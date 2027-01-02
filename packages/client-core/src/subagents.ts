import type { SessionSummary, SubagentInfo, WorkflowAgentState } from "@linkshell/wire";
import type { Locale } from "./i18n.js";
import type { TimelineItem } from "./timeline.js";

type ToolItem = Extract<TimelineItem, { kind: "tool" }>;

/** How a sub-agent is doing, in the words every client shows it with. */
export type SubagentPhase = "running" | "paused" | "completed" | "failed" | "stopped" | "unknown";

interface SubagentStatus {
  phase: SubagentPhase;
  /** At work or paused: its clock runs and it counts as running. */
  live: boolean;
}

function isSubagentSpawn(item: TimelineItem): item is ToolItem {
  return item.kind === "tool" && item.detail?.type === "subagent" && (item.detail.action ?? "spawn") === "spawn";
}

function phaseOf(state: WorkflowAgentState): SubagentPhase {
  return state === "pending" ? "running" : state;
}

/**
 * One rule for both clients. What the agent reports about itself wins (a workflow's state, its
 * worker's, the call's own `state`), then the computer's record of it (which knows a background
 * agent is still at work after its call returned), then the call: running while it is reported
 * running or its own timeline is in a turn.
 */
export function subagentStatus(
  item: ToolItem,
  record?: Pick<SubagentInfo, "running" | "failed" | "state"> | undefined,
  workerState?: WorkflowAgentState,
): SubagentStatus {
  const detail = item.detail?.type === "subagent" ? item.detail : undefined;
  const reported = detail?.workflow?.state ?? workerState ?? detail?.state ?? record?.state;
  let phase: SubagentPhase;
  if (reported) phase = phaseOf(reported);
  else if (record) phase = record.running ? "running" : record.failed ? "failed" : "completed";
  else if (item.status === "failed") phase = "failed";
  else if (item.status === "in_progress" || item.status === "pending" || item.sub?.turnActive === true) phase = "running";
  else phase = "completed";
  return { phase, live: phase === "running" || phase === "paused" };
}

/** Every sub-agent the timeline started, nested ones included, each once. */
export function timelineSubagents(view: { readonly items: readonly TimelineItem[] } | undefined): ToolItem[] {
  const out: ToolItem[] = [];
  const seen = new Set<string>();
  const visit = (items: readonly TimelineItem[]) => {
    for (const item of items) {
      if (item.kind !== "tool") continue;
      if (isSubagentSpawn(item) && !seen.has(item.id)) {
        seen.add(item.id);
        out.push(item);
      }
      if (item.sub?.items.length) visit(item.sub.items);
    }
  };
  if (view) visit(view.items);
  return out;
}

/** A computer's record of a sub-agent: what it reports about itself wins over its `running` flag. */
export function subagentRecordLive(record: Pick<SubagentInfo, "running" | "state" | "workflow">): boolean {
  const reported = record.workflow?.state ?? record.state;
  return reported ? reported === "running" || reported === "paused" || reported === "pending" : record.running;
}

interface SubagentCounts {
  total: number;
  running: number;
}

/** A sub-agent only the timeline knows yet (its record hasn't been fetched, or the list failed), as a record. */
function timelineRecord(item: ToolItem, parentToolCallId: string | undefined): SubagentInfo {
  const detail = item.detail?.type === "subagent" ? item.detail : undefined;
  const status = subagentStatus(item);
  return {
    toolCallId: item.id,
    ...(parentToolCallId ? { parentToolCallId } : {}),
    task: detail?.task ?? item.title.replace(/^(?:sub-?agent|agent|workflow)\s*[:：]\s*/i, ""),
    ...(detail?.agentType ? { agentType: detail.agentType } : {}),
    ...(detail?.name ? { name: detail.name } : {}),
    ...(detail?.nativeSessionId ? { nativeSessionId: detail.nativeSessionId } : {}),
    ...(detail?.canCancel !== undefined ? { canCancel: detail.canCancel } : {}),
    running: status.live,
    ...(status.phase === "failed" ? { failed: true } : {}),
    startedAt: detail?.workflow?.startedAt ?? item.ts,
    ...(!status.live && item.endedTs !== undefined ? { endedAt: item.endedTs } : {}),
    ...(status.phase !== "completed" && status.phase !== "running" ? { state: status.phase } : detail?.state ? { state: detail.state } : {}),
    ...(detail?.workflow ? { workflow: detail.workflow } : {}),
  };
}

/**
 * Every sub-agent a session started, each once, newest first: the computer's records, and the
 * ones only the timeline has so far. The list, its count and the running count all come from
 * this, so a number is never shown for agents the list doesn't have.
 */
export function sessionSubagents(
  view: { readonly items: readonly TimelineItem[] } | undefined,
  records?: readonly SubagentInfo[],
): SubagentInfo[] {
  const byId = new Map<string, SubagentInfo>();
  for (const record of records ?? []) {
    if (byId.has(record.toolCallId)) continue;
    const live = subagentRecordLive(record);
    byId.set(record.toolCallId, live === record.running ? record : { ...record, running: live });
  }
  const extra: SubagentInfo[] = [];
  const seen = new Set<string>();
  const visit = (items: readonly TimelineItem[], parent: string | undefined) => {
    for (const item of items) {
      if (item.kind !== "tool") continue;
      let next = parent;
      if (isSubagentSpawn(item)) {
        next = item.id;
        if (!seen.has(item.id)) {
          seen.add(item.id);
          const record = byId.get(item.id);
          if (record) {
            // What the agent reports about itself in the timeline is newer than a fetched record.
            const live = subagentStatus(item, records?.find((entry) => entry.toolCallId === item.id)).live;
            if (live !== record.running) byId.set(item.id, { ...record, running: live });
          } else extra.push(timelineRecord(item, parent));
        }
      }
      if (item.sub?.items.length) visit(item.sub.items, next);
    }
  };
  if (view) visit(view.items, undefined);
  return [...byId.values(), ...extra].sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * How many sub-agents a session started and how many are at work. With the session's list at
 * hand, from the same entries the list shows (`sessionSubagents`); before it is fetched, the
 * host's live count; without either, the timeline.
 */
export function subagentCounts(
  view: { readonly items: readonly TimelineItem[] } | undefined,
  records?: readonly SubagentInfo[],
  summary?: SessionSummary["subagents"],
): SubagentCounts {
  if (!records && summary) return { total: summary.total, running: summary.running };
  const entries = sessionSubagents(view, records);
  return { total: entries.length, running: entries.filter((entry) => entry.running).length };
}

type Words = Record<Locale, string>;

const FALLBACKS: Record<"subagent" | "parent", Words> = {
  subagent: { zh: "子智能体", en: "Subagent", ja: "サブエージェント" },
  parent: { zh: "上级智能体", en: "Parent agent", ja: "親エージェント" },
};

// Swarm is the product word; the Chinese follows the product's own "协作编队 / 共享讨论板".
const SWARM_WORKER: Words = { zh: "Swarm 成员", en: "Swarm worker", ja: "Swarm ワーカー" };
const SWARM_BOARD: Words = { zh: "Swarm 讨论板", en: "Swarm board", ja: "Swarm ボード" };
const WORKFLOW: Words = { zh: "工作流", en: "Workflow", ja: "ワークフロー" };
const WORKFLOW_AGENT: Words = { zh: "工作流 Agent", en: "Workflow agent", ja: "ワークフロー Agent" };
const TEAMWORK: Words = { zh: "协作团队", en: "Teamwork", ja: "Teamwork" };

/** Agent types the hosts and the agents' built-ins send, by their normalized id. */
const ROLES: Record<string, Words> = {
  swarm: SWARM_WORKER,
  workflow: WORKFLOW,
  工作流: WORKFLOW,
  workflowagent: WORKFLOW_AGENT,
  工作流agent: WORKFLOW_AGENT,
  generalpurpose: { zh: "通用", en: "General", ja: "汎用" },
  explore: { zh: "探索", en: "Explore", ja: "探索" },
  plan: { zh: "规划", en: "Plan", ja: "計画" },
  fork: { zh: "分身", en: "Fork", ja: "フォーク" },
  research: { zh: "调研", en: "Research", ja: "調査" },
  researcher: { zh: "调研", en: "Research", ja: "調査" },
  browser: { zh: "浏览器", en: "Browser", ja: "ブラウザ" },
  monitor: { zh: "监控", en: "Monitor", ja: "モニター" },
  teamworkorchestrator: { zh: "团队协调", en: "Team lead", ja: "チームリーダー" },
  teamworkworker: { zh: "团队成员", en: "Team member", ja: "チームメンバー" },
  statuslinesetup: { zh: "状态栏设置", en: "Status line setup", ja: "ステータスライン設定" },
  outputstylesetup: { zh: "输出风格设置", en: "Output style setup", ja: "出力スタイル設定" },
  claudecodeguide: { zh: "Claude Code 指南", en: "Claude Code guide", ja: "Claude Code ガイド" },
};

const normalize = (raw: string) => raw.trim().toLowerCase().replace(/[\s_-]+/g, "");

function roleWords(agentType: string): Words | undefined {
  const key = normalize(agentType);
  const known = ROLES[key];
  if (known) return known;
  // Antigravity's Boost delegates to DeepInvestigator / DeepCoder variants, Teamwork to teamwork_* roles.
  if (key.startsWith("deepinvestigator")) return { zh: "深度调查", en: "Investigator", ja: "調査担当" };
  if (key.startsWith("deepcoder")) return { zh: "深度编码", en: "Coder", ja: "コーディング担当" };
  if (key.startsWith("teamwork")) return TEAMWORK;
  return undefined;
}

/**
 * A sub-agent's type as a short role: known types in the reader's language; any other type is a
 * name the user or the agent defined, shown as written.
 */
export function subagentRoleLabel(agentType: string | undefined, locale: Locale = "zh"): string | undefined {
  const raw = agentType?.trim();
  if (!raw) return undefined;
  return roleWords(raw)?.[locale] ?? raw;
}

/**
 * Names the hosts make up when the agent gave none ("Sub-agent", "Swarm Worker 3", "Swarm Board",
 * "Workflow Agent"), in the reader's language. `null`: a placeholder that names nothing. Any
 * other name was chosen by the user or the agent and comes back unchanged.
 */
function hostMadeName(raw: string, locale: Locale): string | null {
  const name = raw.trim();
  if (!name || /^(?:sub-?agent|agent)$/i.test(name)) return null;
  const worker = /^swarm[\s_-]*worker(?:\s+(\d+))?$/i.exec(name);
  if (worker) return worker[1] ? `${SWARM_WORKER[locale]} ${worker[1]}` : SWARM_WORKER[locale];
  if (/^swarm[\s_-]*board$/i.test(name)) return SWARM_BOARD[locale];
  if (/^(?:workflow[\s_-]*agent|工作流\s*agent)$/i.test(name)) return WORKFLOW_AGENT[locale];
  if (/^(?:workflow|工作流)$/i.test(name)) return WORKFLOW[locale];
  return name;
}

interface SubagentNaming {
  /** The workflow's own name, for a Claude workflow run. */
  workflowName?: string | undefined;
  name?: string | undefined;
  agentType?: string | undefined;
  /** The spawning call's title ("Agent: …", "Sub-agent: …"). */
  title?: string | undefined;
  /** Pass it only where the task may stand in for a missing name (not where it is shown under it). */
  task?: string | undefined;
}

interface SubagentDisplay {
  title: string;
  /** Its type as a role, when that adds to the title. */
  role?: string;
}

/**
 * What a sub-agent is called on every client: the workflow's or the agent's own name, else its
 * role, else the call's title, else its task, else a word for it ("子智能体", or for the agent
 * above it "上级智能体"). Only names the host made up are translated.
 */
export function subagentDisplay(
  source: SubagentNaming | undefined,
  locale: Locale = "zh",
  fallback: "subagent" | "parent" = "subagent",
): SubagentDisplay {
  const role = subagentRoleLabel(source?.agentType, locale);
  const fromTitle = source?.title?.replace(/^(?:sub-?agent|agent|workflow)\s*[:：]\s*/i, "");
  const task = source?.task?.trim().split("\n", 1)[0]?.trim();
  const candidates = [source?.workflowName?.trim(), source?.name && hostMadeName(source.name, locale), role, fromTitle && hostMadeName(fromTitle, locale), task];
  const title = candidates.find((value): value is string => typeof value === "string" && value.length > 0) ?? FALLBACKS[fallback][locale];
  const redundant = !role || title === role || title.toLowerCase().startsWith(role.toLowerCase());
  return redundant ? { title } : { title, role };
}
