import type { SessionSummary } from "@linkshell/wire";

/**
 * Distinct session attention phases preserving `offline` and `unknown` states separately from `idle`.
 * Invariant (U2): `offline` and `unknown` MUST NEVER collapse into `idle` or trigger completion alerts.
 */
export type AttentionPhase = "waiting" | "running" | "idle" | "error" | "offline" | "unknown";

export interface AttentionEvent {
  sessionId: string;
  kind: "waiting" | "finished" | "failed";
}

export function sessionNeedsAttention(session: SessionSummary): boolean {
  return (
    session.state === "waiting" ||
    session.pendingPermissions > 0 ||
    Boolean(session.permission?.questions?.length) ||
    Boolean(session.asyncQuestions?.length)
  );
}

export function attentionPhase(session: SessionSummary): AttentionPhase {
  if (sessionNeedsAttention(session)) return "waiting";
  switch (session.state) {
    case "running":
      return "running";
    case "idle":
      return "idle";
    case "error":
      return "error";
    case "offline":
      return "offline";
    case "unknown":
      return "unknown";
    case "waiting":
      return "waiting";
  }
}

export function attentionPhases(
  sessions: Record<string, SessionSummary>,
): Map<string, AttentionPhase> {
  const phases = new Map<string, AttentionPhase>();
  for (const session of Object.values(sessions)) {
    if (!session.archived) phases.set(session.id, attentionPhase(session));
  }
  return phases;
}

/**
 * Computes user-notifiable transitions between two snapshots of `sessions`.
 * - A session seen for the first time emits nothing (connecting never replays stale alerts).
 * - Sub-agent completions (`parentId` set) belong to their parent, so only `waiting` is emitted.
 * - ONLY an explicit `running -> idle` transition emits `"finished"`; `running -> offline` and
 *   `running -> unknown` never emit `"finished"` (U2).
 */
export function attentionEvents(
  previous: ReadonlyMap<string, AttentionPhase>,
  next: ReadonlyMap<string, AttentionPhase>,
  sessions: Record<string, SessionSummary>,
): AttentionEvent[] {
  const events: AttentionEvent[] = [];
  for (const [sessionId, phase] of next) {
    const before = previous.get(sessionId);
    if (before === undefined || before === phase) continue;
    if (phase === "waiting") {
      events.push({ sessionId, kind: "waiting" });
      continue;
    }
    if (before !== "running" || sessions[sessionId]?.parentId) continue;
    if (phase === "idle") events.push({ sessionId, kind: "finished" });
    else if (phase === "error") events.push({ sessionId, kind: "failed" });
  }
  return events;
}
