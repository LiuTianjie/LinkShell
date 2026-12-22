import type { SessionUpdate } from "@linkshell/wire";
import type { HistoryItem } from "./types.js";

type ToolUpdate = Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>;

/**
 * Calls the session's log still has open although the agent's own history, read again, ends them.
 * An item already logged is skipped on import, so a log that an older host left with a stale
 * `in_progress` (or one re-emitted after the call ended) never heals by itself. Only what the
 * history says last counts: a call it reopens after an end (a teammate's next turn) stays open.
 * The closing update carries the status and the call's parent, not the result again: that is
 * already in the log.
 */
export function settledCalls(history: HistoryItem[], open: string[] | undefined): { update: SessionUpdate; ts?: number }[] {
  if (!open?.length) return [];
  const last = new Map<string, { update: ToolUpdate; ts?: number }>();
  for (const item of history) {
    for (const update of item.updates) {
      if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && update.status) last.set(update.toolCallId, { update, ts: item.ts });
    }
  }
  return open.flatMap((toolCallId) => {
    const ended = last.get(toolCallId);
    const status = ended?.update.status;
    if (!ended || (status !== "completed" && status !== "failed")) return [];
    const parent = ended.update.parentToolCallId;
    return [{ update: { sessionUpdate: "tool_call_update" as const, toolCallId, status, ...(parent ? { parentToolCallId: parent } : {}) }, ts: ended.ts }];
  });
}

/**
 * The end of every sub-agent turn the history ends last: what heals a log an older host wrote
 * without them (a foreground agent whose own transcript never said its turn was over). The log
 * can't be asked which ones it lacks, so a driver sends these once per session, not on every import.
 */
export function settledSubturns(history: HistoryItem[]): { update: SessionUpdate; ts?: number }[] {
  const last = new Map<string, { update: Extract<SessionUpdate, { sessionUpdate: "ls_turn" }>; ts?: number }>();
  for (const item of history) {
    for (const update of item.updates) {
      if (update.sessionUpdate === "ls_turn" && update.parentToolCallId) last.set(update.parentToolCallId, { update, ts: item.ts });
    }
  }
  return [...last.values()].filter((entry) => entry.update.state === "ended");
}

/**
 * Every spawn card the history ends with a sub-agent's final `state`, as that end: what lets a
 * client with only the latest card count the session's running sub-agents right. Sent once per
 * session, like `settledSubturns`, for a log an older host wrote without the state. `skip`: cards
 * whose current snapshot the driver sends anyway (a teammate's, a workflow's).
 */
export function settledSpawnCards(history: HistoryItem[], skip?: ReadonlySet<string>): { update: SessionUpdate; ts?: number }[] {
  const last = new Map<string, { update: ToolUpdate; ts?: number }>();
  for (const item of history) {
    for (const update of item.updates) {
      if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && (update.status || update.detail)) last.set(update.toolCallId, { update, ts: item.ts });
    }
  }
  return [...last.values()].flatMap(({ update, ts }) => {
    const detail = update.detail?.type === "subagent" ? update.detail : undefined;
    const state = detail?.state;
    if (skip?.has(update.toolCallId) || !detail || !state || state === "running" || state === "paused" || state === "pending" || (update.status !== "completed" && update.status !== "failed")) return [];
    const parent = update.parentToolCallId;
    return [{ update: { sessionUpdate: "tool_call_update" as const, toolCallId: update.toolCallId, status: update.status, detail, ...(parent ? { parentToolCallId: parent } : {}) }, ts }];
  });
}
