import { pathToFileURL } from "node:url";
import { contentBlockSchema, sessionGoalSchema } from "@linkshell/wire";
import type {
  ContentBlock,
  PermissionOption,
  SessionConfigOption,
  SessionUpdate,
  StopReason,
  ToolCallContent,
  ToolCallStatus,
  ToolDetail,
  ToolKind,
} from "@linkshell/wire";
import { describeClaudeTool } from "../claude/transcript.js";
import { inlineImage } from "../images.js";
import type { HistoryItem } from "../types.js";
import { arr, obj, str, type Json } from "../../json.js";

// Normalizes Agent Client Protocol updates into LinkShell's (ACP-shaped) wire
// updates. Wire updates deliberately mirror ACP, so this is mostly validation
// and trimming of fields LinkShell doesn't carry.

const TOOL_KINDS = new Set(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);
const TOOL_STATUSES = new Set(["pending", "in_progress", "completed", "failed"]);

export function toContentBlock(raw: unknown): ContentBlock | undefined {
  const block = obj(raw);
  if (!block) return undefined;
  const normalized: Json = Object.fromEntries(Object.entries(block).filter(([, value]) => value !== null));
  if (block.type === "image" || block.type === "audio") normalized.mimeType = str(block.mimeType) ?? str(block.mediaType) ?? `${block.type}/*`;
  if (block.type === "image" && str(block.data)) {
    const image = inlineImage(str(block.data), str(normalized.mimeType));
    if (!image) return undefined;
    Object.assign(normalized, image);
  }
  if (block.type === "resource_link") normalized.name = str(block.name) ?? str(block.title) ?? str(block.uri);
  if (block.type === "resource" && obj(block.resource)) normalized.resource = Object.fromEntries(Object.entries(obj(block.resource)!).filter(([, value]) => value !== null));
  const parsed = contentBlockSchema.safeParse(normalized);
  return parsed.success ? parsed.data : undefined;
}

export function toolContent(raw: unknown): ToolCallContent[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const content: ToolCallContent[] = [];
  for (const entry of raw) {
    const item = obj(entry);
    if (!item) continue;
    if (item.type === "content") {
      const block = toContentBlock(item.content);
      if (block) content.push({ type: "content", content: block });
    } else if (item.type === "diff" && str(item.path) && typeof item.newText === "string") {
      content.push({ type: "diff", path: str(item.path)!, oldText: str(item.oldText) ?? null, newText: item.newText });
    } else if (item.type === "diff" && Array.isArray(item.changes)) {
      content.push(...v2Diff(item));
    } else if (item.type === "terminal" && str(item.terminalId)) {
      content.push({ type: "terminal", terminalId: str(item.terminalId)! });
    }
  }
  return content;
}

/** Attribute a git patch only when its path is unambiguous; otherwise retain it once as a whole. */
function v2Diff(item: Json): ToolCallContent[] {
  const changes = arr(item.changes).map(obj).filter((change): change is Json => !!change && typeof change.path === "string");
  const patch = str(obj(item.patch)?.text) ?? "";
  const pieces = obj(item.patch)?.format === "git_patch" ? patch.split(/(?=^diff --git )/m).filter((part) => part.trim()) : [];
  const pathOf = (piece: string) => {
    const path = /^\+\+\+ (.+)$/m.exec(piece)?.[1] ?? /^--- (.+)$/m.exec(piece)?.[1];
    if (!path || path.startsWith('"') || path === "/dev/null") return undefined;
    return path.split("\t")[0]!.replace(/^[ab]\//, "");
  };
  const assigned = pieces.map((piece) => {
    const path = pathOf(piece);
    const matches = path ? changes.filter((change) => [change.path, change.oldPath].some((candidate) => typeof candidate === "string" && (candidate === path || candidate.endsWith(`/${path}`)))) : [];
    return { piece, change: matches.length === 1 ? matches[0] : undefined };
  });
  const split = !!patch && assigned.length > 0 && assigned.every((part) => part.change) && new Set(assigned.map((part) => part.change)).size === assigned.length;
  const content: ToolCallContent[] = changes.map((change) => ({ type: "patch", path: change.operation === "move" ? str(change.oldPath) ?? str(change.path)! : str(change.path)!,
    movePath: change.operation === "move" ? str(change.path) : undefined,
    change: change.operation === "add" || change.operation === "copy" ? "add" : change.operation === "delete" ? "delete" : "update",
    diff: split ? assigned.find((part) => part.change === change)?.piece ?? "" : change.operation === "copy" ? `copy from ${String(change.oldPath)}\ncopy to ${String(change.path)}` : "",
  }));
  if (patch && !split) content.push({ type: "content", content: { type: "text", text: patch } });
  return content;
}

function toolKind(value: unknown): ToolKind {
  return typeof value === "string" && TOOL_KINDS.has(value) ? (value as ToolKind) : "other";
}

function toolStatus(value: unknown): ToolCallStatus | undefined {
  return typeof value === "string" && TOOL_STATUSES.has(value) ? (value as ToolCallStatus) : undefined;
}

function locations(raw: unknown) {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((entry) => {
    const location = obj(entry);
    return str(location?.path) ? [{ path: str(location?.path)!, line: typeof location?.line === "number" ? location.line : undefined }] : [];
  });
}

/** Where an option came from decides which ACP method changes it. */
export type ConfigSource = "configOptions" | "modes" | "models";
export type SourcedConfigOption = SessionConfigOption & { source: ConfigSource };

/** Reads ACP `configOptions` / `modes` / legacy `models` into LinkShell config options. */
/** The option a session's model is chosen with: what a model given at creation sets, and what a new session can be offered. */
export function modelOption<T extends SessionConfigOption>(options: T[]): T | undefined {
  return options.find((option) => option.category === "model" && option.type !== "boolean" && option.values.length > 0);
}

export function toConfigOptions(response: unknown): SourcedConfigOption[] {
  const source = obj(response);
  if (!source) return [];
  const options: SourcedConfigOption[] = [];
  for (const raw of arr(source.configOptions)) {
    const option = obj(raw);
    const id = str(option?.configId) ?? str(option?.id);
    if (!option || !["select", "boolean"].includes(String(option.type)) || !id) continue;
    const rawCategory = str(option.category) ?? id;
    const category: SessionConfigOption["category"] =
      rawCategory === "model" || rawCategory === "mode" || rawCategory === "model_config"
        ? rawCategory
        : rawCategory.includes("thought") || rawCategory.includes("effort")
          ? "effort"
          : "other";
    if (option.type === "boolean") {
      if (typeof option.currentValue !== "boolean") continue;
      options.push({
        id,
        name: str(option.name) ?? id,
        description: str(option.description),
        type: "boolean",
        category,
        current: option.currentValue ? "on" : "off",
        values: [{ value: "on", name: "开" }, { value: "off", name: "关" }],
        source: "configOptions",
      });
      continue;
    }
    const values = arr(option.options).flatMap((entry) => {
      const value = obj(entry);
      if (!value) return [];
      if (Array.isArray(value.options)) {
        const group = str(value.name) ?? str(value.groupId) ?? str(value.group);
        return value.options.flatMap((inner) => {
          const v = obj(inner);
          return str(v?.value) ? [{ value: str(v?.value)!, name: str(v?.name) ?? str(v?.value)!, description: str(v?.description), group }] : [];
        });
      }
      return str(value.value) ? [{ value: str(value.value)!, name: str(value.name) ?? str(value.value)!, description: str(value.description) }] : [];
    });
    options.push({
      id,
      name: str(option.name) ?? id,
      description: str(option.description),
      category,
      current: str(option.currentValue) ?? values[0]?.value ?? "",
      values,
      source: "configOptions",
    });
  }
  const modes = obj(source.modes);
  if (modes && !options.some((option) => option.category === "mode")) {
    const values = arr(modes.availableModes).flatMap((entry) => {
      const mode = obj(entry);
      return str(mode?.id) ? [{ value: str(mode?.id)!, name: str(mode?.name) ?? str(mode?.id)!, description: str(mode?.description) }] : [];
    });
    if (values.length > 0) {
      options.push({ id: "mode", name: "Mode", category: "mode", current: str(modes.currentModeId) ?? values[0]!.value, values, source: "modes" });
    }
  }
  const models = obj(source.models);
  if (models && !options.some((option) => option.category === "model")) {
    const values = arr(models.availableModels).flatMap((entry) => {
      const model = obj(entry);
      const id = str(model?.modelId) ?? str(model?.id);
      return id ? [{ value: id, name: str(model?.name) ?? id, description: str(model?.description) }] : [];
    });
    if (values.length > 0) {
      options.push({ id: "model", name: "Model", category: "model", current: str(models.currentModelId) ?? values[0]!.value, values, source: "models" });
    }
  }
  // Copilot lists "auto" three times; a menu shows each choice once.
  return options.map((option) => ({
    ...option,
    values: option.values.filter((value, index, all) => all.findIndex((other) => other.value === value.value) === index),
  }));
}

/**
 * Agent-specific tool metadata some ACP adapters attach in `_meta`. Only
 * Claude's adapter does today (`_meta.claudeCode.toolName`); anything else
 * renders from ACP's generic `title` and `kind`.
 */
/** The spawning tool call of a sub-agent's update (Claude: `_meta.claudeCode.parentToolUseId`). */
function parentOf(update: Record<string, unknown>): string | undefined {
  return str(obj(obj(update._meta)?.claudeCode)?.parentToolUseId);
}

function normalizeRawInput(rawInput: unknown): unknown {
  const input = obj(rawInput);
  if (!input) return rawInput;
  const command = str(input.command) ?? str(input.CommandLine) ?? str(input.command_line) ?? str(input.commandLine);
  const cwd = str(input.cwd) ?? str(input.Cwd) ?? str(input.WorkingDirectory) ?? str(input.working_dir) ?? str(input.workingDirectory);
  const path = str(input.path) ?? str(input.Path) ?? str(input.file_path) ?? str(input.AbsolutePath) ?? str(input.TargetFile);
  const url = str(input.url) ?? str(input.Url);
  if (
    (command && input.command === undefined) ||
    (cwd && input.cwd === undefined) ||
    (path && input.path === undefined && input.file_path === undefined) ||
    (url && input.url === undefined)
  ) {
    return {
      ...input,
      ...(command && input.command === undefined ? { command } : {}),
      ...(cwd && input.cwd === undefined ? { cwd } : {}),
      ...(path && input.path === undefined && input.file_path === undefined ? { path } : {}),
      ...(url && input.url === undefined ? { url } : {}),
    };
  }
  return rawInput;
}

function normalizeRawOutput(rawOutput: unknown): unknown {
  const output = obj(rawOutput);
  if (!output) return rawOutput;
  const combined = str(output.output) ?? str(output.combinedOutput) ?? str(output.combined_output);
  const exitCode = typeof output.exitCode === "number" ? output.exitCode : typeof output.exit_code === "number" ? output.exit_code : undefined;
  if ((combined && output.output === undefined) || (exitCode !== undefined && output.exitCode === undefined)) {
    return {
      ...output,
      ...(combined && output.output === undefined ? { output: combined } : {}),
      ...(exitCode !== undefined && output.exitCode === undefined ? { exitCode } : {}),
    };
  }
  return rawOutput;
}

function isAntigravitySubagentCall(update: Record<string, unknown>): boolean {
  const meta = obj(update._meta);
  if (meta?.is_mcp_tool_call === true) return false;
  const title = str(update.title)?.trim();
  const name = str(update.name)?.trim();
  return (
    title === "Running start_subagent" ||
    title === "Run start_subagent?" ||
    name === "start_subagent" ||
    name === "invoke_subagent" ||
    name === "define_subagent" ||
    name === "swarm" ||
    name === "read_board" ||
    name === "post_message" ||
    name === "swarm_wait" ||
    name === "send_message" ||
    name === "manage_subagents" ||
    name === "run_workflow"
  );
}

function toolDetail(update: Record<string, unknown>): ToolDetail | undefined {
  const claudeTool = str(obj(obj(update._meta)?.claudeCode)?.toolName);
  if (claudeTool) return describeClaudeTool(claudeTool, obj(update.rawInput) ?? {}).detail;
  // Claude's adapter reports `/compact` (and compacting by itself) as a call of no tool.
  if (update.kind === "think" && str(update.title) === "Compact conversation") return { type: "compaction" };
  if (isAntigravitySubagentCall(update)) {
    const name = str(update.name)?.trim();
    const input = obj(update.rawInput);
    if (name === "swarm") {
      const action = str(input?.action);
      const workerName = str(input?.name) ?? str(input?.title);
      const brief = str(input?.brief);
      const model = str(input?.model);
      if (action === "kill") {
        return { type: "subagent", action: "stop", ...(workerName ? { name: workerName } : {}) };
      }
      if (action === "status" || action === "models") {
        return { type: "subagent", action: "list" };
      }
      if (action === "model" || action === "title") {
        return {
          type: "subagent",
          action: "message",
          ...(workerName ? { name: workerName } : {}),
          ...(model ? { model } : {}),
          ...(str(input?.title) ? { task: str(input?.title) } : {}),
        };
      }
      return {
        type: "subagent",
        action: "spawn",
        agentType: "swarm",
        ...(workerName ? { name: workerName } : {}),
        ...(brief ? { task: brief.slice(0, 2000) } : {}),
        ...(model ? { model } : {}),
      };
    }
    if (name === "read_board") {
      return { type: "subagent", action: "list", name: "Swarm Board" };
    }
    if (name === "post_message") {
      const msg = str(input?.text);
      return { type: "subagent", action: "message", name: "Swarm Board", ...(msg ? { task: msg.slice(0, 2000) } : {}) };
    }
    if (name === "swarm_wait") {
      return { type: "subagent", action: "wait", name: "Swarm Board" };
    }
    if (name === "define_subagent") {
      const subName = str(input?.Name);
      const desc = str(input?.Description);
      return { type: "subagent", action: "list", ...(subName ? { name: subName } : {}), ...(desc ? { task: desc.slice(0, 2000) } : {}) };
    }
    if (name === "send_message") {
      const recipient = str(input?.Recipient);
      const msg = str(input?.Message);
      return {
        type: "subagent",
        action: "message",
        ...(recipient ? { nativeSessionId: recipient } : {}),
        ...(msg ? { task: msg.slice(0, 2000) } : {}),
      };
    }
    if (name === "manage_subagents") {
      const action = str(input?.Action);
      return { type: "subagent", action: action === "list" ? "list" : "stop" };
    }
    if (name === "run_workflow") {
      const description = str(input?.Description);
      return {
        type: "subagent",
        action: "spawn",
        agentType: "workflow",
        ...(description ? { name: description.slice(0, 80), task: description.slice(0, 2000) } : { name: "Workflow" }),
      };
    }
    const firstSubagent = obj(arr(input?.Subagents)[0]);
    const agentType = str(input?.subagent_type) ?? str(input?.agent_name) ?? str(input?.TypeName) ?? str(firstSubagent?.TypeName);
    const roleName = str(input?.Role) ?? str(firstSubagent?.Role) ?? agentType;
    const task = str(input?.task) ?? str(input?.task_description) ?? str(input?.prompt) ?? str(input?.Prompt) ?? str(firstSubagent?.Prompt);
    const model = str(input?.Model) ?? str(firstSubagent?.Model);
    return {
      type: "subagent",
      action: "spawn",
      ...(agentType ? { agentType } : {}),
      ...(roleName ? { name: roleName } : {}),
      ...(task ? { task } : {}),
      ...(model ? { model } : {}),
    };
  }
  return undefined;
}

/** Maps one ACP `session/update` payload. Returns undefined for kinds LinkShell doesn't carry. */
export function normalizeAcpUpdate(raw: unknown): SessionUpdate | undefined {
  const update = obj(raw);
  if (!update) return undefined;
  switch (update.sessionUpdate) {
    case "user_message_chunk":
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const content = toContentBlock(update.content);
      if (!content) return undefined;
      const messageId = str(update.messageId);
      if (update.sessionUpdate === "user_message_chunk") {
        // A sub-agent's prompt is its spawning call's input; don't show it as the user's.
        if (parentOf(update)) return undefined;
        const said = withoutContext(content);
        return said ? { sessionUpdate: "user_message_chunk", messageId, content: said } : undefined;
      }
      // Agent chunks without an id get one from the ItemTracker.
      return { sessionUpdate: update.sessionUpdate, messageId: messageId ?? "", content, parentToolCallId: parentOf(update) };
    }
    case "tool_call": {
      const toolCallId = str(update.toolCallId);
      if (!toolCallId) return undefined;
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        parentToolCallId: parentOf(update),
        title: str(update.title) ?? str(update.name) ?? "Tool",
        // Claude's adapter keeps the tool's own name in its metadata.
        name: str(update.name) ?? str(obj(obj(update._meta)?.claudeCode)?.toolName),
        kind: toolKind(update.kind),
        status: toolStatus(update.status) ?? "pending",
        rawInput: normalizeRawInput(update.rawInput),
        rawOutput: normalizeRawOutput(update.rawOutput),
        content: toolContent(update.content),
        locations: locations(update.locations),
        detail: toolDetail(update),
      };
    }
    case "tool_call_update": {
      const toolCallId = str(update.toolCallId);
      if (!toolCallId) return undefined;
      // Workflow's tool result only acknowledges launch. Its durable artifacts
      // and task notification settle the run, including when ACP owns the turn.
      const workflow = str(obj(obj(update._meta)?.claudeCode)?.toolName) === "Workflow";
      return {
        sessionUpdate: "tool_call_update",
        toolCallId,
        parentToolCallId: parentOf(update),
        status: workflow && update.status === "completed" ? "in_progress" : toolStatus(update.status),
        title: str(update.title) ?? undefined,
        name: str(update.name),
        kind: typeof update.kind === "string" ? toolKind(update.kind) : undefined,
        locations: locations(update.locations),
        rawInput: normalizeRawInput(update.rawInput),
        detail: workflow ? undefined : toolDetail(update),
        content: toolContent(update.content),
        rawOutput: normalizeRawOutput(update.rawOutput),
      };
    }
    case "plan":
      return {
        sessionUpdate: "plan",
        entries: arr(update.entries).flatMap((entry) => {
          const plan = obj(entry);
          if (!str(plan?.content)) return [];
          const status = plan?.status === "completed" || plan?.status === "in_progress" ? plan.status : "pending";
          const priority = plan?.priority === "high" || plan?.priority === "low" ? plan.priority : "medium";
          return [{ content: str(plan?.content)!, status, priority }];
        }),
      };
    case "available_commands_update": {
      // Skills come with a paragraph each, and some agents list one twice: a
      // device needs the name and a line about it.
      const seen = new Set<string>();
      return {
        sessionUpdate: "available_commands_update",
        availableCommands: arr(update.availableCommands).flatMap((entry) => {
          const command = obj(entry);
          const name = str(command?.name);
          if (!name || seen.has(name)) return [];
          seen.add(name);
          return [{ name, description: brief(str(command?.description) ?? ""), hint: str(obj(command?.input)?.hint) }];
        }),
      };
    }
    case "current_mode_update":
      return str(update.currentModeId) ? { sessionUpdate: "current_mode_update", currentModeId: str(update.currentModeId)! } : undefined;
    case "config_option_update": {
      const options = toConfigOptions({ configOptions: update.configOptions }).map(({ source: _source, ...option }) => option);
      return Array.isArray(update.configOptions) ? { sessionUpdate: "ls_config", options } : undefined;
    }
    case "session_info_update": {
      const air = obj(obj(obj(update._meta)?.jetbrains)?.air);
      if (air && Object.hasOwn(air, "goal")) {
        if (air.goal === null) return { sessionUpdate: "ls_goal", goal: null };
        const goal = sessionGoalSchema.safeParse(air.goal);
        if (goal.success) return { sessionUpdate: "ls_goal", goal: goal.data };
      }
      return typeof update.title === "string" || update.title === null || update.updatedAt !== undefined
        ? { sessionUpdate: "session_info_update", title: update.title === null ? null : str(update.title), updatedAt: update.updatedAt === null ? null : str(update.updatedAt) } : undefined;
    }
    case "usage_update":
      return {
        sessionUpdate: "usage_update",
        usedTokens: typeof update.used === "number" ? update.used : undefined,
        contextWindow: typeof update.size === "number" ? update.size : undefined,
        cost: update.cost === null ? null : typeof obj(update.cost)?.amount === "number" && str(obj(update.cost)?.currency)
          ? { amount: obj(update.cost)!.amount as number, currency: str(obj(update.cost)!.currency)! } : undefined,
      };
    case "notice": {
      const title = str(update.title);
      if (!title) return undefined;
      if (update.severity === "error") return { sessionUpdate: "ls_error", code: "agent_notice", message: title, hint: str(update.description) };
      return { sessionUpdate: "ls_notice", level: update.severity === "warning" ? "warning" : "info", title, detail: str(update.description) };
    }
    default:
      return undefined;
  }
}

const UPDATE_KINDS = new Set([
  "user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan", "available_commands_update",
  "current_mode_update", "config_option_update", "session_info_update", "usage_update", "notice",
  // Mapped with state of their own, in `updates.ts`.
  "compaction_update", "compaction_summary_chunk", "plan_update", "plan_removed", "session_message", "session_message_chunk", "tool_call_content_chunk",
]);
const V2_UPDATE_KINDS = new Set(["user_message", "agent_message", "agent_thought", "terminal_update", "terminal_output_chunk"]);

/** Whether a `session/update` of this kind has a mapping at all: one that maps to nothing may still be a kind LinkShell knows, sent with nothing to show. */
export function mapsAcpUpdateKind(kind: unknown, version: 1 | 2): boolean {
  return typeof kind === "string" && (UPDATE_KINDS.has(kind) || (version === 2 && V2_UPDATE_KINDS.has(kind)));
}

export interface AcpUnmappedCount {
  /** `update`: a `session/update` kind; `notification` and `request`: a method the agent called. */
  kind: "update" | "notification" | "request";
  name: string;
  count: number;
}

/**
 * What an agent sent that LinkShell has no mapping for. An agent that starts
 * sending something new is how an upstream change first shows: each name is
 * said once in the log and counted every time, so it can be read later
 * without the log filling with it.
 */
export class AcpUnmapped {
  private readonly seen = new Map<string, AcpUnmappedCount>();

  constructor(private readonly log: (message: string) => void) {}

  note(kind: AcpUnmappedCount["kind"], name: unknown): void {
    const label = (typeof name === "string" && name ? name : "(unnamed)").slice(0, 120);
    const key = `${kind}\n${label}`;
    const entry = this.seen.get(key);
    if (entry) { entry.count += 1; return; }
    // An agent that invents names without end must not grow this without end.
    if (this.seen.size >= 200) return;
    this.seen.set(key, { kind, name: label, count: 1 });
    this.log(`${kind === "update" ? "session update" : kind} "${label}" has no mapping and is dropped (said once; counted from here on)`);
  }

  counts(): AcpUnmappedCount[] {
    return [...this.seen.values()].map((entry) => ({ ...entry }));
  }
}

export interface TrackedUpdate {
  update: SessionUpdate;
  /** Present on the update that completes a native item, for de-duplication. */
  itemId?: string;
}

type OpenKind = "agent" | "thought" | "user";

/** FNV-1a, for content-derived ids of messages that arrive without one. */
function contentHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Gives streamed ACP updates stable item ids and closes messages. Agents that
 * stamp `messageId` (Claude does, identically live and on replay) get ids that
 * match across session/load and transcripts. Messages without one get an id
 * derived from their content, so a later replay maps to the same item.
 */
export class AcpItemTracker {
  private open?: { kind: OpenKind; messageId: string; synthetic: boolean; text: string; parent?: string };
  private syntheticCounter = 0;
  private readonly finishedTools = new Set<string>();
  /** How often each user text has been seen, so repeats ("yes", "continue") get distinct ids. */
  private readonly userOccurrences = new Map<string, number>();

  feed(update: SessionUpdate): TrackedUpdate[] {
    const out: TrackedUpdate[] = [];
    if (update.sessionUpdate === "ls_message") {
      out.push(...this.close());
      out.push({ update, itemId: `message:${update.role}:${update.messageId}:${contentHash(JSON.stringify(update))}` });
      return out;
    }
    if (
      update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk" ||
      update.sessionUpdate === "user_message_chunk"
    ) {
      const kind: OpenKind =
        update.sessionUpdate === "agent_message_chunk" ? "agent" : update.sessionUpdate === "agent_thought_chunk" ? "thought" : "user";
      let messageId = update.messageId || "";
      const synthetic = !messageId;
      if (synthetic) {
        // Consecutive id-less chunks of one kind belong to the same message.
        messageId =
          this.open && this.open.kind === kind && this.open.synthetic ? this.open.messageId : `pending-${++this.syntheticCounter}`;
      }
      const parent = update.sessionUpdate === "user_message_chunk" ? undefined : update.parentToolCallId;
      if (this.open && (this.open.kind !== kind || this.open.messageId !== messageId || this.open.parent !== parent)) out.push(...this.close());
      if (!this.open) this.open = { kind, messageId, synthetic, text: "", parent };
      if (update.content.type === "text") this.open.text += update.content.text;
      out.push({ update: { ...update, messageId } as SessionUpdate });
      return out;
    }
    if (update.sessionUpdate === "usage_update") {
      out.push({ update });
      return out;
    }
    // Any other update ends the message in progress.
    out.push(...this.close());
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const terminal = update.status === "completed" || update.status === "failed";
      const itemId = terminal && !this.finishedTools.has(update.toolCallId) ? `tool:${update.toolCallId}` : undefined;
      if (itemId) this.finishedTools.add(update.toolCallId);
      out.push({ update, itemId });
      return out;
    }
    out.push({ update });
    return out;
  }

  /** Closes the open message (turn end, end of a history replay). */
  close(): TrackedUpdate[] {
    const open = this.open;
    this.open = undefined;
    if (!open) return [];
    let itemKey = open.synthetic ? `h${contentHash(open.text)}` : open.messageId;
    if (open.kind === "user") {
      // Agents (Claude among them) mint their own id for a prompt and don't echo
      // it live, so the id we see live never matches the one on replay. Key user
      // messages by content and occurrence instead, which both sides agree on.
      const hash = contentHash(open.text.replace(/\s+/g, " ").trim());
      const occurrence = this.userOccurrences.get(hash) ?? 0;
      this.userOccurrences.set(hash, occurrence + 1);
      itemKey = `h${hash}#${occurrence}`;
    }
    return [
      {
        update: { sessionUpdate: "ls_message_done", messageId: open.messageId, role: open.kind, parentToolCallId: open.parent },
        itemId: `${open.kind}:${itemKey}`,
      },
    ];
  }
}

/**
 * Groups a replay (session/load) into history items, keeping only complete
 * items. Pass the session's tracker so live messages that follow continue the
 * same numbering.
 */
export function toHistory(
  updates: SessionUpdate[],
  tracker = new AcpItemTracker(),
  timeOf?: (update: SessionUpdate) => number | undefined,
  /** Receives what isn't a finished item yet (a turn under way: its start, tool calls still running), in order. */
  unfinished?: SessionUpdate[],
): HistoryItem[] {
  const tracked = [
    ...updates.flatMap((update) => {
      const ts = timeOf?.(update);
      return tracker.feed(update).map((entry) => ({ ...entry, ts }));
    }),
    ...tracker.close().map((entry) => ({ ...entry, ts: undefined as number | undefined })),
  ];
  const history: HistoryItem[] = [];
  let group: SessionUpdate[] = [];
  let groupTs: number | undefined;
  const toolGroups = new Map<string, { updates: SessionUpdate[]; ts?: number }>();
  // Calls whose item is already in the history, and how many later words on each there have been.
  const closed = new Map<string, number>();
  const position = new Map<SessionUpdate, number>(tracked.map((entry, index) => [entry.update, index]));
  for (const { update, itemId, ts } of tracked) {
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const late = closed.get(update.toolCallId);
      if (late !== undefined && update.sessionUpdate === "tool_call_update") {
        // More about a call that already ended (a background task reporting back): history too, not something under way.
        closed.set(update.toolCallId, late + 1);
        history.push({ itemId: `tool:${update.toolCallId}+${late + 1}`, updates: [update], ts });
        continue;
      }
      const entry = toolGroups.get(update.toolCallId) ?? { updates: [], ts };
      entry.updates.push(update);
      entry.ts ??= ts;
      toolGroups.set(update.toolCallId, entry);
      if (itemId) {
        history.push({ itemId, updates: entry.updates, ts: entry.ts });
        toolGroups.delete(update.toolCallId);
        closed.set(update.toolCallId, 0);
      }
      continue;
    }
    if (
      ((update.sessionUpdate === "ls_turn" && update.state === "ended" && !update.parentToolCallId) ||
        update.sessionUpdate === "usage_update") &&
      group.length === 0 &&
      history.length > 0
    ) {
      history[history.length - 1]!.updates.push(update);
      continue;
    }
    group.push(update);
    groupTs ??= ts;
    if (itemId) {
      history.push({ itemId, updates: group, ts: groupTs });
      group = [];
      groupTs = undefined;
    }
  }
  if (unfinished) {
    const rest = [...group, ...[...toolGroups.values()].flatMap((entry) => entry.updates)];
    unfinished.push(...rest.sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0)));
  }
  return history;
}

const CONTEXT_OPEN = "<previous-conversation>";
const CONTEXT_CLOSE = "</previous-conversation>";

/** A prompt with `context` ahead of it: sent to the agent, not shown as what the user said. */
export function withContext(prompt: Json[], context: string | undefined): Json[] {
  return context ? [{ type: "text", text: `${CONTEXT_OPEN}\n${context}\n${CONTEXT_CLOSE}` }, ...prompt] : prompt;
}

/** What the user said, when an agent replays a prompt that carried context. */
export function withoutContext(content: ContentBlock): ContentBlock | undefined {
  if (content.type !== "text" || !content.text.startsWith(CONTEXT_OPEN)) return content;
  const end = content.text.indexOf(CONTEXT_CLOSE);
  const rest = end < 0 ? "" : content.text.slice(end + CONTEXT_CLOSE.length).trimStart();
  return rest ? { type: "text", text: rest } : undefined;
}

function toAcpResourceUri(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    const normalized = trimmed.replace(/\\/g, "/");
    return `file:///${normalized
      .split("/")
      .map((seg, idx) => (idx === 0 ? seg : encodeURIComponent(seg)))
      .join("/")}`;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("/")) {
    try {
      return pathToFileURL(trimmed).href;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function toAcpPrompt(content: ContentBlock[]): Json[] {
  return content.flatMap((block): Json[] => {
    switch (block.type) {
      case "text":
        return [{ ...block }];
      case "image":
      case "audio":
        return block.data ? [{ ...block }] : [];
      case "resource_link": {
        const { kind: _kind, ...rest } = block;
        return [{ ...rest, uri: toAcpResourceUri(block.uri) }];
      }
      case "resource":
        return [{
          ...block,
          resource: {
            ...block.resource,
            uri: toAcpResourceUri(block.resource.uri),
          },
        }];
      default:
        return [];
    }
  });
}

export function toStopReason(value: unknown): StopReason {
  switch (value) {
    case "cancelled":
    case "refusal":
    case "max_tokens":
    case "max_turn_requests":
    case "end_turn":
    case "error":
      return value;
    default:
      return "unknown";
  }
}

export interface AcpPermissionRequest {
  update: Extract<SessionUpdate, { sessionUpdate: "ls_permission" }>;
}

function extractSecurityWarning(rawMeta: unknown): string | undefined {
  const raw = obj(rawMeta)?.["agy.security.warning"];
  if (typeof raw === "string") return raw.trim() || undefined;
  const warning = obj(raw);
  if (!warning) return undefined;
  return [str(warning.title), str(warning.message)].filter(Boolean).join("：") || undefined;
}

export function mapPermissionRequest(params: unknown, requestId: string): AcpPermissionRequest | undefined {
  const payload = obj(params);
  const subject = obj(payload?.subject);
  const toolCall = obj(payload?.toolCall) ?? (subject?.type === "tool_call" ? obj(subject.toolCall) : subject?.type === "command" ? { toolCallId: subject.toolCallId, kind: "execute", rawInput: { command: subject.command, cwd: subject.cwd } } : undefined);
  let securityWarning = extractSecurityWarning(payload?._meta) ?? extractSecurityWarning(toolCall?._meta);
  const options: PermissionOption[] = arr(payload?.options).flatMap((entry) => {
    const option = obj(entry);
    const kind = option?.kind;
    if (!str(option?.optionId) || (kind !== "allow_once" && kind !== "allow_always" && kind !== "reject_once" && kind !== "reject_always")) {
      return [];
    }
    securityWarning ??= extractSecurityWarning(option?._meta);
    return [{ optionId: str(option?.optionId)!, name: str(option?.name) ?? str(option?.optionId)!, kind }];
  });
  if (options.length === 0) return undefined;
  const normalizedInput = normalizeRawInput(toolCall?.rawInput);
  const rawInput = obj(normalizedInput);
  const baseDetail = str(payload?.description) ?? (subject?.type === "command" ? str(subject.command) : undefined) ?? str(rawInput?.command) ?? str(rawInput?.file_path) ?? str(rawInput?.path) ?? str(rawInput?.url);
  const detail = [baseDetail, securityWarning].filter(Boolean).join("\n") || undefined;
  return {
    update: {
      sessionUpdate: "ls_permission",
      requestId,
      toolCallId: str(toolCall?.toolCallId),
      title: str(payload?.title) ?? str(toolCall?.title) ?? "需要授权",
      detail,
      tool: toolCall ? {
        title: str(toolCall.title), kind: typeof toolCall.kind === "string" ? toolKind(toolCall.kind) : undefined,
        rawInput: normalizedInput, content: toolContent(toolCall.content), locations: locations(toolCall.locations),
      } : undefined,
      options,
    },
  };
}

/** The first line or so of a description. */
function brief(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}
