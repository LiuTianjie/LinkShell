import { z } from "zod";
import { asyncQuestionSchema } from "./async-questions.js";
import { sessionGoalSchema } from "./goal.js";
import { backgroundTaskSchema, permissionOptionSchema, questionAnswerSchema, questionSchema, sessionDriverSchema, sessionStateSchema, toolKindSchema } from "./model.js";
import { contentBlockSchema, toolCallContentSchema, toolCallStatusSchema } from "./content.js";
export * from "./content.js";
import { workflowAgentStateSchema, workflowSchema } from "./workflow.js";

// Session updates mirror ACP's `SessionUpdate` shapes (discriminated by
// `sessionUpdate`) so one renderer works for every agent. LinkShell-specific
// updates use the `ls_` prefix.

export const toolCallLocationSchema = z.object({
  path: z.string(),
  line: z.number().int().optional(),
});
export type ToolCallLocation = z.infer<typeof toolCallLocationSchema>;

/**
 * What a tool call is, when the agent tells us more than ACP's coarse `kind`.
 * Host drivers fill it from each agent's own tool names; clients render it the
 * same way for every agent and fall back to `title` + `kind` without it.
 */
export const mcpAppDisplayModeSchema = z.enum(["inline", "fullscreen"]);

export const toolDetailSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("mcp"),
    server: z.string(),
    tool: z.string(),
    /**
     * The tool has a page of its own (an MCP App), which `mcp.resource` reads.
     * Codex and Claude sessions. It may arrive in a later `tool_call_update` than the
     * call's card, when the host had to look the tool up first. `connector`:
     * the Codex connector (server `codex_apps`) the page belongs to, which
     * `mcp.call` needs for that server.
     */
    app: z.object({ resourceUri: z.string(), displayMode: mcpAppDisplayModeSchema.optional(), connector: z.string().optional() }).optional(),
  }),
  z.object({
    type: z.literal("subagent"),
    /** spawn starts a sub-agent (its work nests under this call); the rest talk to one. */
    action: z.enum(["spawn", "message", "wait", "stop", "resume", "list"]).default("spawn"),
    task: z.string().optional(),
    /** The sub-agent's role or type, e.g. "Explore". */
    agentType: z.string().optional(),
    /** A named agent's address, distinct from its role. */
    name: z.string().optional(),
    nativeSessionId: z.string().optional(),
    canCancel: z.boolean().optional(),
    model: z.string().optional(),
    /** Agent outcome when a tool's coarse completed/failed state is insufficient. */
    state: workflowAgentStateSchema.optional(),
    /** A Claude workflow is a background run containing its own agents. Counts are observed, not a predicted total. */
    workflow: workflowSchema.optional(),
  }),
  z.object({ type: z.literal("skill"), name: z.string(), description: z.string().optional() }),
  z.object({ type: z.literal("web_search"), query: z.string().optional() }),
  z.object({ type: z.literal("image_generation"), prompt: z.string().optional() }),
  z.object({ type: z.literal("compaction") }),
  z.object({ type: z.literal("review"), phase: z.enum(["started", "finished"]) }),
  /** The agent asked the user something (the first question, when there were several). */
  z.object({ type: z.literal("question"), text: z.string(), more: z.number().int().optional() }),
]);
export type ToolDetail = z.infer<typeof toolDetailSchema>;

export const planEntrySchema = z.object({
  content: z.string(),
  priority: z.enum(["high", "medium", "low"]).default("medium"),
  status: z.enum(["pending", "in_progress", "completed"]),
});
export type PlanEntry = z.infer<typeof planEntrySchema>;

/**
 * Turn modes hosts send in `ls_turn.mode`: Antigravity's `/boost` (an orchestrator that delegates to
 * deep investigator / coder agents), `/swarm` (workers on a shared board), `/teamwork` (a team
 * of sub-agents), plan mode, and a turn that works toward an active goal.
 */
export const TURN_MODES = ["boost", "swarm", "teamwork", "plan", "goal"] as const;
export type TurnMode = (typeof TURN_MODES)[number];

export const stopReasonSchema = z.enum(["end_turn", "cancelled", "error", "max_tokens", "max_turn_requests", "refusal", "unknown"]).catch("unknown");
export type StopReason = z.infer<typeof stopReasonSchema>;

export const sessionConfigOptionSchema = z.object({
  /** Agent-defined id; "model" and "mode" are the common ones. */
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  type: z.enum(["select", "boolean"]).optional(),
  category: z.enum(["model", "model_config", "mode", "effort", "other"]).default("other"),
  current: z.string(),
  values: z.array(
    z.object({
      value: z.string(),
      name: z.string(),
      description: z.string().optional(),
      badge: z.string().optional(),
      group: z.string().optional(),
    }),
  ),
});
export type SessionConfigOption = z.infer<typeof sessionConfigOptionSchema>;

export const permissionResolutionReasonSchema = z.enum([
  "selected",
  "cancelled",
  "expired",
  "resolved_elsewhere",
  "host_restarted",
]);
export type PermissionResolutionReason = z.infer<typeof permissionResolutionReasonSchema>;

export const retractionModeSchema = z.enum(["both", "conversation", "code"]);
export type RetractionMode = z.infer<typeof retractionModeSchema>;

const strictSessionUpdateSchema = z.discriminatedUnion("sessionUpdate", [
  z.object({
    sessionUpdate: z.literal("ls_message"),
    messageId: z.string(), role: z.enum(["user", "agent", "thought", "session"]),
    parentToolCallId: z.string().optional(),
    content: z.array(contentBlockSchema).optional(),
    append: z.boolean().optional(),
    senderSessionId: z.string().optional(), recipientSessionId: z.string().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("user_message_chunk"),
    messageId: z.string().optional(),
    content: contentBlockSchema,
  }),
  z.object({
    sessionUpdate: z.literal("agent_message_chunk"),
    phase: z.enum(["commentary", "partial_answer", "final_answer"]).optional(),
    /** A proposed plan is streamed Markdown, distinct from the execution checklist. */
    proposedPlan: z.literal(true).optional(),
    parentToolCallId: z.string().optional(),
    messageId: z.string(),
    content: contentBlockSchema,
    /** Replaces any buffered partial text for `messageId` (e.g. compacted turn chunks). */
    replace: z.boolean().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("agent_thought_chunk"),
    parentToolCallId: z.string().optional(),
    messageId: z.string(),
    content: contentBlockSchema,
    /** Replaces any buffered partial thought for `messageId` (e.g. compacted turn chunks). */
    replace: z.boolean().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("tool_call"),
    toolCallId: z.string(),
    /** Set when a sub-agent made this call: the sub-agent's own (spawn) tool call. */
    parentToolCallId: z.string().optional(),
    title: z.string(),
    name: z.string().optional(),
    kind: toolKindSchema,
    status: toolCallStatusSchema,
    rawInput: z.unknown().optional(),
    rawOutput: z.unknown().optional(),
    content: z.array(toolCallContentSchema).optional(),
    locations: z.array(toolCallLocationSchema).optional(),
    detail: toolDetailSchema.optional(),
  }),
  z.object({
    sessionUpdate: z.literal("tool_call_update"),
    toolCallId: z.string(),
    parentToolCallId: z.string().optional(),
    status: toolCallStatusSchema.optional(),
    title: z.string().optional(),
    name: z.string().optional(),
    kind: toolKindSchema.optional(),
    rawInput: z.unknown().optional(),
    locations: z.array(toolCallLocationSchema).optional(),
    detail: toolDetailSchema.optional(),
    /** Replaces the tool call's content when present. */
    content: z.array(toolCallContentSchema).optional(),
    /** Streamed output appended to the tool call's running output. */
    appendOutput: z.string().optional(),
    replaceOutput: z.string().optional(),
    /** Appends `content` entries onto the tool call instead of replacing prior content (ACP v2 `tool_call_content_chunk`). */
    appendContent: z.boolean().optional(),
    /** ACP v2 null/empty content clears every previous diff and attachment. */
    replaceContent: z.boolean().optional(),
    rawOutput: z.unknown().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("plan"),
    parentToolCallId: z.string().optional(),
    entries: z.array(planEntrySchema),
    planId: z.string().optional(),
    title: z.string().optional(),
    explanation: z.string().optional(),
    markdown: z.string().nullable().optional(),
    path: z.string().nullable().optional(),
    removed: z.boolean().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("ls_goal"),
    goal: sessionGoalSchema.nullable(),
  }),
  z.object({
    sessionUpdate: z.literal("available_commands_update"),
    availableCommands: z.array(
      z.object({ name: z.string(), description: z.string(), hint: z.string().optional() }),
    ),
  }),
  z.object({
    sessionUpdate: z.literal("current_mode_update"),
    currentModeId: z.string(),
  }),
  z.object({
    sessionUpdate: z.literal("session_info_update"),
    title: z.string().nullable().optional(),
    updatedAt: z.string().nullable().optional(),
    model: z.string().optional(),
    prUrl: z.string().nullable().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("usage_update"),
    // Only accounting-bearing updates are additive; context-window snapshots are not usage.
    accounting: z.object({ id: z.string(), scope: z.enum(["turn", "session"]), model: z.string().optional(), timestamp: z.number().optional() }).optional(),
    usedTokens: z.number().optional(),
    contextWindow: z.number().optional(),
    cost: z.object({ amount: z.number(), currency: z.string() }).nullable().optional(),
    tokens: z.object({ totalTokens: z.number(), inputTokens: z.number(), outputTokens: z.number(), thoughtTokens: z.number().nullish(), cachedReadTokens: z.number().nullish(), cachedWriteTokens: z.number().nullish() }).optional(),
  }),
  // ── LinkShell extensions ──
  z.object({
    sessionUpdate: z.literal("ls_async_questions"),
    questions: z.array(asyncQuestionSchema),
  }),
  z.object({
    sessionUpdate: z.literal("ls_message_done"),
    phase: z.enum(["commentary", "partial_answer", "final_answer"]).optional(),
    parentToolCallId: z.string().optional(),
    messageId: z.string(),
    role: z.enum(["agent", "thought", "user"]),
    /**
     * Questions the message asks without stopping the turn (Codex Desktop's
     * `request_user_input_async`): answered by an ordinary message that quotes
     * them (`asyncQuestionReply`). An app that predates them shows the text only.
     */
    questions: z.array(asyncQuestionSchema).optional(),
  }),
  /** Selectable session settings (model, permission mode, effort…) as the agent reports them. */
  z.object({
    sessionUpdate: z.literal("ls_config"),
    options: z.array(sessionConfigOptionSchema),
  }),
  z.object({
    sessionUpdate: z.literal("ls_notice"),
    parentToolCallId: z.string().optional(),
    level: z.enum(["info", "warning"]),
    title: z.string(),
    detail: z.string().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("ls_turn"),
    /** A sub-agent's turn: whether the sub-agent under this call is working. */
    parentToolCallId: z.string().optional(),
    state: z.enum(["started", "ended"]),
    turnId: z.string().optional(),
    stopReason: stopReasonSchema.optional(),
    /**
     * On `started`: the way the agent was asked to work this turn (`TURN_MODES` lists the known
     * ones). A string on the wire, so a newer host can name a mode an older app shows as nothing;
     * anything malformed is dropped rather than failing the update. Absent: an ordinary turn.
     */
    mode: z.string().max(64).optional().catch(undefined),
  }),
  z.object({
    sessionUpdate: z.literal("ls_permission"),
    requestId: z.string(),
    childSessionId: z.string().optional(),
    toolCallId: z.string().optional(),
    title: z.string(),
    detail: z.string().optional(),
    tool: z.object({ title: z.string().optional(), kind: toolKindSchema.optional(), rawInput: z.unknown().optional(), content: z.array(toolCallContentSchema).optional(), locations: z.array(toolCallLocationSchema).optional() }).optional(),
    /** URL interactions stay out of form answers and are opened only after consent. */
    url: z.object({ url: z.string(), elicitationId: z.string() }).optional(),
    options: z.array(permissionOptionSchema).min(1),
    /**
     * The agent is asking the user something: answer with `sessions.answer`.
     * `options` then hold what else can be done (skip the questions, stop),
     * which is also all an app that predates questions can offer.
     */
    questions: z.array(questionSchema).optional(),
  }),
  z.object({
    sessionUpdate: z.literal("ls_permission_resolved"),
    requestId: z.string(),
    optionId: z.string().optional(),
    /** Why this pending request closed when no explicit user option was chosen. */
    reason: permissionResolutionReasonSchema.optional(),
    /** How questions were answered, for the record. */
    answers: z.array(questionAnswerSchema).optional(),
  }),
  z.object({
    sessionUpdate: z.literal("ls_driver"),
    driver: sessionDriverSchema,
    deviceId: z.string().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("ls_status"),
    state: sessionStateSchema,
    turnActive: z.boolean().optional(),
  }),
  /** A background task as it is now (the whole record each time: the latest for its id holds). */
  z.object({
    sessionUpdate: z.literal("ls_task"),
    task: backgroundTaskSchema,
  }),
  z.object({
    sessionUpdate: z.literal("ls_error"),
    parentToolCallId: z.string().optional(),
    code: z.string(),
    message: z.string(),
    hint: z.string().optional(),
    retryable: z.boolean().optional(),
  }),
  /** Retracts reverted turns from the client's rendered timeline view when an agent rolls back history. */
  z.object({
    sessionUpdate: z.literal("ls_retracted"),
    targetTurnCount: z.number().int().nonnegative().optional(),
    dropTurns: z.number().int().nonnegative().optional(),
    mode: retractionModeSchema.optional(),
    reason: z.string().optional(),
  }),
]);
const KNOWN_SESSION_UPDATES = new Set<string>(
  strictSessionUpdateSchema.options.map((opt) => opt.shape.sessionUpdate.value),
);
export type SessionUpdate = z.infer<typeof strictSessionUpdateSchema>;
export const sessionUpdateSchema = z.union([
  strictSessionUpdateSchema,
  z
    .looseObject({ sessionUpdate: z.string().min(1) })
    .refine((u) => !KNOWN_SESSION_UPDATES.has(u.sessionUpdate), {
      message: "Invalid known sessionUpdate payload",
    })
    .transform((u) => u as SessionUpdate),
]);
export type SessionUpdateKind = SessionUpdate["sessionUpdate"];

/** Live ACP notices are not session history and never change execution state. */
export const sessionNoticeSchema = z.object({ severity: z.string(), title: z.string(), description: z.string().optional() });
export type SessionNotice = z.infer<typeof sessionNoticeSchema>;

/** One entry in a session's append-only event log. */
export const sessionEventSchema = z.object({
  sessionId: z.string(),
  seq: z.number().int().positive(),
  ts: z.number(),
  update: sessionUpdateSchema,
});
export type SessionEvent = z.infer<typeof sessionEventSchema>;
