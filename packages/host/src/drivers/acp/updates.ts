import { StringDecoder } from "node:string_decoder";
import { sessionUpdateSchema, type ContentBlock, type SessionUpdate, type ToolCallStatus } from "@linkshell/wire";
import { normalizeAcpUpdate, toContentBlock, toolContent, withoutContext } from "./mapper.js";
import type { Json } from "../../json.js";

const object = (value: unknown): Json => value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
const blocks = (value: unknown): ContentBlock[] => Array.isArray(value) ? value.flatMap((entry) => { const block = toContentBlock(entry); return block ? [block] : []; }) : [];
const optional = (value: unknown) => typeof value === "string" ? value : undefined;
const LIMIT = 1024 * 1024;

/** Stateful snapshots are scoped to one session, so IDs from other sessions never collide. */
export class AcpUpdates {
  private readonly compactions = new Map<string, { status: ToolCallStatus; title: string; content: ContentBlock[]; error?: string }>();
  private readonly terminals = new Map<string, { output: string; decoder: StringDecoder; calls: Set<string>; command?: string; cwd?: string; exitStatus?: unknown }>();

  map(raw: unknown, version: 1 | 2): SessionUpdate[] {
    const update = object(raw);
    const kind = update.sessionUpdate;
    if (kind === "compaction_update" || kind === "compaction_summary_chunk") {
      const id = optional(update.compactionId); if (!id) return [];
      const state = this.compactions.get(id) ?? { status: "in_progress", title: "整理上下文", content: [] };
      if (kind === "compaction_update") {
        state.status = update.status === "completed" ? "completed" : update.status === "failed" || update.status === "cancelled" ? "failed" : "in_progress";
        state.title = update.status === "cancelled" ? "上下文整理已取消" : "整理上下文";
        if (update.summary !== undefined) state.content = blocks(update.summary);
        if (update.error !== undefined) state.error = optional(update.error);
      } else {
        const content = toContentBlock(update.content); if (content) state.content.push(content);
      }
      this.compactions.set(id, state);
      return [{ sessionUpdate: "tool_call_update", toolCallId: `acp:compaction:${id}`, title: state.title, kind: "think", status: state.status,
        detail: { type: "compaction" }, replaceContent: true, content: state.content.map((content) => ({ type: "content", content })), rawOutput: state.error ?? null }];
    }
    if (kind === "plan_update") {
      const plan = object(update.plan), id = optional(plan.planId); if (!id) return [];
      const mapped = normalizeAcpUpdate({ sessionUpdate: "plan", entries: plan.entries });
      if (!mapped || mapped.sessionUpdate !== "plan") return [];
      return [{ ...mapped, planId: id, markdown: plan.type === "markdown" ? optional(plan.content) : null, path: plan.type === "file" ? optional(plan.uri) : null }];
    }
    if (kind === "plan_removed" && typeof update.planId === "string") return [{ sessionUpdate: "plan", entries: [], planId: update.planId, removed: true }];
    if (kind === "session_message" || kind === "session_message_chunk" || (version === 2 && ["user_message", "agent_message", "agent_thought"].includes(String(kind)))) {
      const id = optional(update.messageId); if (!id) return [];
      let content = kind === "session_message_chunk" ? blocks([update.content]) : update.content === undefined ? undefined : blocks(update.content);
      if (kind === "user_message" && content) {
        content = content.flatMap((block) => { const cleaned = withoutContext(block); return cleaned ? [cleaned] : []; });
        if (content.length === 0) return [];
      }
      return [{ sessionUpdate: "ls_message", messageId: id, role: kind === "user_message" ? "user" : kind === "agent_thought" ? "thought" : kind === "agent_message" ? "agent" : "session",
        content, append: kind === "session_message_chunk" || undefined, senderSessionId: optional(update.senderSessionId), recipientSessionId: optional(update.recipientSessionId) }];
    }
    if (kind === "tool_call_content_chunk") {
      const toolCallId = optional(update.toolCallId); if (!toolCallId) return [];
      const content = toolContent([update.content]);
      if (!content?.length) return [];
      const result: SessionUpdate[] = [{ sessionUpdate: "tool_call_update", toolCallId, appendContent: true, content }];
      if (version === 2) {
        for (const item of content) {
          if (item.type !== "terminal") continue;
          const terminal = this.terminal(item.terminalId);
          if (!terminal.calls.has(toolCallId)) {
            terminal.calls.add(toolCallId);
            result.push(this.terminalUpdate(toolCallId, terminal));
          }
        }
      }
      return result;
    }
    if (version === 2 && (kind === "terminal_update" || kind === "terminal_output_chunk")) {
      const id = optional(update.terminalId); if (!id) return [];
      const terminal = this.terminal(id);
      let appended = "", replaced = false;
      if (kind === "terminal_output_chunk" && typeof update.data === "string") {
        appended = terminal.decoder.write(Buffer.from(update.data, "base64"));
        terminal.output += appended;
      }
      if (kind === "terminal_update") {
        if (update.output !== undefined) {
          terminal.decoder = new StringDecoder("utf8");
          const rawData = optional(object(update.output).data);
          terminal.output = rawData ? Buffer.from(rawData, "base64").toString("utf8") : "";
          replaced = true;
        }
        if (update.command !== undefined) terminal.command = optional(update.command);
        if (update.cwd !== undefined) terminal.cwd = optional(update.cwd);
        if (update.exitStatus !== undefined) {
          terminal.exitStatus = update.exitStatus;
          if (update.exitStatus !== null) {
            const tail = terminal.decoder.end();
            terminal.output += tail; appended += tail;
          }
        }
      }
      terminal.output = terminal.output.slice(-LIMIT);
      if (kind === "terminal_output_chunk" && !appended) return [];
      // Keep a bounded backlog for late references, without retransmitting it on each chunk.
      return [...terminal.calls].map((toolCallId) => ({
        sessionUpdate: "tool_call_update", toolCallId,
        ...(replaced ? { replaceOutput: terminal.output } : appended ? { appendOutput: appended } : {}),
        ...(kind === "terminal_update" ? { rawOutput: { command: terminal.command, cwd: terminal.cwd, exitStatus: terminal.exitStatus } } : {}),
      }));
    }
    let mapped = normalizeAcpUpdate(raw);
    if (!mapped) return [];
    if (version === 2 && mapped.sessionUpdate === "tool_call_update") {
      mapped = { ...mapped, replaceContent: update.content !== undefined,
        ...(update.title === null ? { title: "工具" } : {}), ...(update.name === null ? { name: "" } : {}),
        ...(update.kind === null ? { kind: "other" } : {}), ...(update.status === null ? { status: "pending" } : {}),
        ...(update.content === null ? { content: [] } : {}), ...(update.locations === null ? { locations: [] } : {}),
      };
    }
    const result = [mapped];
    if (version === 2 && (mapped.sessionUpdate === "tool_call" || mapped.sessionUpdate === "tool_call_update")) {
      for (const item of mapped.content ?? []) {
        if (item.type !== "terminal") continue;
        const terminal = this.terminal(item.terminalId);
        if (!terminal.calls.has(mapped.toolCallId)) {
          terminal.calls.add(mapped.toolCallId);
          result.push(this.terminalUpdate(mapped.toolCallId, terminal));
        }
      }
    }
    return result;
  }

  private terminal(id: string) {
    let terminal = this.terminals.get(id);
    if (!terminal) { terminal = { output: "", decoder: new StringDecoder("utf8"), calls: new Set() }; this.terminals.set(id, terminal); }
    return terminal;
  }
  private terminalUpdate(toolCallId: string, terminal: ReturnType<AcpUpdates["terminal"]>): SessionUpdate {
    return { sessionUpdate: "tool_call_update", toolCallId, replaceOutput: terminal.output,
      rawOutput: { command: terminal.command, cwd: terminal.cwd, exitStatus: terminal.exitStatus },
    };
  }
}

export function usageUpdate(value: unknown): SessionUpdate | undefined {
  const parsed = sessionUpdateSchema.safeParse({ sessionUpdate: "usage_update", tokens: value });
  return parsed.success ? parsed.data : undefined;
}
