import type { AcpAgentAdapter } from "../adapter.js";

const MODE_UPDATE = /^\[MODE_UPDATE\] (\S+)\s*$/;

export const geminiAdapter = (): AcpAgentAdapter => ({
  /**
   * Gemini says a session's approval mode changed in a message of fixed
   * wording, `[MODE_UPDATE] <mode>` (its `acpSession.ts`,
   * `handleApprovalModeChanged`), not in ACP's `current_mode_update`: shown
   * as sent, it reads as something the model wrote.
   */
  translateUpdate(_nativeId: string, update: unknown): unknown {
    const sent = update as { sessionUpdate?: unknown; content?: { type?: unknown; text?: unknown } | null } | null;
    if (sent?.sessionUpdate !== "agent_message_chunk" || sent.content?.type !== "text" || typeof sent.content.text !== "string") return undefined;
    const mode = MODE_UPDATE.exec(sent.content.text)?.[1];
    return mode ? { sessionUpdate: "current_mode_update", currentModeId: mode } : undefined;
  },
});
