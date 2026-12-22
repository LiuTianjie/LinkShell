import { type TimelineItem, type WorkflowRecord, type WorkflowRecords } from "@linkshell/client-core";
import type { SubagentInfo, Workflow, WorkflowAgent, WorkflowAgentState } from "@linkshell/wire";
import { localText } from "./locale-text";

type ToolItem = Extract<TimelineItem, { kind: "tool" }>;
type SubagentDetail = Extract<NonNullable<ToolItem["detail"]>, { type: "subagent" }>;

interface EnrichedToolCache {
  task: string | undefined;
  state: SubagentDetail["state"];
  workflow: Workflow | undefined;
  result: ToolItem;
}

const enrichedToolCache = new WeakMap<ToolItem, EnrichedToolCache>();

function enrichWorkflowTool(
  item: ToolItem,
  workflow: Workflow | undefined,
  record: WorkflowRecord | undefined,
  entry: SubagentInfo | undefined,
): ToolItem {
  const detail = item.detail?.type === "subagent" ? item.detail : undefined;
  const task = detail?.task ?? record?.task ?? entry?.task;
  const state = detail?.state ?? entry?.state ?? (entry?.running ? "running" : entry?.failed ? "failed" : undefined);
  if (
    detail &&
    detail.action === "spawn" &&
    detail.task === task &&
    detail.state === state &&
    detail.workflow === workflow
  ) {
    return item;
  }
  const cached = enrichedToolCache.get(item);
  if (cached && cached.task === task && cached.state === state && cached.workflow === workflow) {
    return cached.result;
  }
  const result: ToolItem = {
    ...item,
    detail: {
      ...detail,
      type: "subagent",
      action: "spawn",
      task,
      state,
      workflow,
    },
  };
  enrichedToolCache.set(item, { task, state, workflow, result });
  return result;
}

/** Keep paginated child placeholders out of the main conversation, without discarding their transcripts. */
export function sessionTimelineItems(items: TimelineItem[], records: WorkflowRecords | undefined, listed: SubagentInfo[] | undefined): TimelineItem[] {
  const workflows = new Map<string, Workflow>();
  const parents = new Map<string, string>();
  const children = new Set<string>();
  const entries = new Map(listed?.map((entry) => [entry.toolCallId, entry]));
  const visit = (list: TimelineItem[], parent?: string) => {
    for (const item of list) {
      if (item.kind !== "tool") continue;
      if (parent) parents.set(item.id, parent);
      if (item.detail?.type === "subagent" && item.detail.workflow) workflows.set(item.id, item.detail.workflow);
      if (item.sub) visit(item.sub.items, item.id);
    }
  };
  visit(items);
  for (const entry of listed ?? []) {
    if (entry.parentToolCallId) parents.set(entry.toolCallId, entry.parentToolCallId);
    if (entry.workflow) workflows.set(entry.toolCallId, entry.workflow);
  }
  // These snapshots survive pagination and follow the latest event sequence.
  for (const record of Object.values(records ?? {})) workflows.set(record.toolCallId, record.workflow);
  for (const [call, workflow] of workflows) {
    for (const agent of workflow.agents ?? []) {
      if (agent.toolCallId) parents.set(agent.toolCallId, call);
    }
  }
  for (const call of parents.keys()) {
    const seen = new Set([call]);
    let parent = parents.get(call);
    while (parent && !seen.has(parent)) {
      if (workflows.has(parent)) { children.add(call); break; }
      seen.add(parent);
      parent = parents.get(parent);
    }
  }
  let out: TimelineItem[] | undefined;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    let next: TimelineItem | undefined = item;
    if (item.kind === "tool") {
      if (children.has(item.id)) {
        next = undefined;
      } else {
        const workflow = workflows.get(item.id);
        const entry = entries.get(item.id);
        if (workflow || entry) {
          next = enrichWorkflowTool(item, workflow, records?.[item.id], entry);
        }
      }
    }
    if (next !== item) {
      out ??= items.slice(0, i);
    }
    if (out && next !== undefined) {
      out.push(next);
    }
  }
  return out ?? items;
}

// Getters, so `workflowStateText[state]` reads in the current language wherever it is used.
export const workflowStateText = {
  get pending() { return localText({ zh: "等待中", en: "Waiting", ja: "待機中" }); },
  get running() { return localText({ zh: "运行中", en: "Running", ja: "実行中" }); },
  get paused() { return localText({ zh: "已暂停", en: "Paused", ja: "一時停止" }); },
  get completed() { return localText({ zh: "已完成", en: "Done", ja: "完了" }); },
  get failed() { return localText({ zh: "失败", en: "Failed", ja: "失敗" }); },
  get stopped() { return localText({ zh: "已停止", en: "Stopped", ja: "停止済み" }); },
  get unknown() { return localText({ zh: "结果待确认", en: "Unconfirmed", ja: "結果未確認" }); },
} satisfies Record<WorkflowAgentState, string>;

export interface WorkflowGroup { id: string; title: string; agents: WorkflowAgent[]; }

export function findWorkflowAgent(records: WorkflowRecords | undefined, callId: string): WorkflowAgent | undefined {
  for (const record of Object.values(records ?? {})) {
    const agent = record.workflow.agents?.find((entry) => entry.toolCallId === callId);
    if (agent) return agent;
  }
  return undefined;
}

export function workflowGroups(workflow: Workflow): WorkflowGroup[] {
  const agents = workflow.agents ?? [];
  const phases = [...(workflow.phases ?? [])].sort((a, b) => a.order - b.order);
  const ids = new Set(phases.map((phase) => phase.id));
  const groups = phases.map((phase) => ({ id: phase.id, title: phase.title, agents: agents.filter((agent) => agent.phaseId === phase.id) }));
  const ungrouped = agents.filter((agent) => !agent.phaseId || !ids.has(agent.phaseId));
  if (ungrouped.length) groups.push({ id: "ungrouped", title: phases.length ? localText({ zh: "未分组", en: "Ungrouped", ja: "未分類" }) : "Agent", agents: ungrouped });
  return groups;
}

export function workflowCounts(workflow: Workflow) {
  const agents = workflow.agents ?? [];
  return {
    started: workflow.started ?? agents.filter((agent) => agent.state !== "pending").length,
    completed: workflow.completed ?? agents.filter((agent) => agent.state === "completed").length,
    running: agents.filter((agent) => agent.state === "running").length,
    paused: agents.filter((agent) => agent.state === "paused").length,
    failed: agents.filter((agent) => agent.state === "failed").length,
    pending: agents.filter((agent) => agent.state === "pending").length,
  };
}

export function workflowCurrentPhase(workflow: Workflow): string | undefined {
  return workflowGroups(workflow).find((group) => group.id !== "ungrouped" && group.agents.some((agent) => agent.state === "running" || agent.state === "paused"))?.title;
}

export function workflowElapsed(record: WorkflowRecord, now: number): number {
  const workflow = record.workflow;
  if (workflow.durationMs !== undefined) return workflow.durationMs;
  return Math.max(0, (workflow.endedAt ?? now) - (workflow.startedAt ?? record.startedAt));
}

export function workflowFromTool(item: Extract<TimelineItem, { kind: "tool" }>): WorkflowRecord {
  const detail = item.detail?.type === "subagent" ? item.detail : undefined;
  const workflow = detail?.workflow ?? {};
  return {
    toolCallId: item.id, task: detail?.task ?? item.title, startedAt: item.ts, lastSeq: 0,
    workflow: { ...workflow, name: workflow.name ?? item.title.replace(/^Workflow:\s*/, ""),
      state: workflow.state ?? (item.status === "failed" ? "failed" : undefined), endedAt: workflow.endedAt ?? item.endedTs },
  };
}
