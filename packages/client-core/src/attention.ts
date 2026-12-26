import type { SessionSummary } from "@linkshell/wire";
import { t, type Locale } from "./i18n.js";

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

/**
 * True when the session itself is running a turn, OR when it is idle between turns while
 * its Swarm workers, sub-agents, workflows, or background tasks are still actively running.
 * Offline, unknown, and error sessions are never promoted to running.
 */
export function sessionHasActiveWork(session: SessionSummary): boolean {
  if (session.state === "running") return true;
  if (session.state !== "idle") return false;
  return (session.subagents?.running ?? 0) > 0 || (session.tasks?.running ?? 0) > 0;
}

export function attentionPhase(session: SessionSummary): AttentionPhase {
  if (sessionNeedsAttention(session)) return "waiting";
  if (sessionHasActiveWork(session)) return "running";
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

/**
 * How a session is shown in lists, headers and badges, on every client (docs/design/visual-system.md,
 * 状态): waiting on the person (an approval, an answer, or something else), running, failed, offline
 * (the session's process is gone, its state is unconfirmed, or its computer can't be reached), idle.
 */
type SessionDisplayState = "waiting-approval" | "waiting-answer" | "needs-you" | "running" | "failed" | "offline" | "idle";

export function sessionDisplayState(session: SessionSummary, options: { reachable?: boolean } = {}): SessionDisplayState {
  // A computer that can't be reached says nothing current about its sessions.
  if (options.reachable === false) return "offline";
  // A question waits on the person even while the agent keeps running.
  if (session.permission?.questions?.length || session.asyncQuestions?.length) return "waiting-answer";
  if (session.permission || session.pendingPermissions > 0) return "waiting-approval";
  switch (session.state) {
    case "waiting":
      return "needs-you";
    case "running":
      return "running";
    case "error":
      return "failed";
    case "offline":
    case "unknown":
      return "offline";
    case "idle":
      return sessionHasActiveWork(session) ? "running" : "idle";
  }
}

export type SessionStateTone = "waiting" | "running" | "danger" | "neutral";

/** Colour only says running, waiting on you and failed; offline and idle are grey. */
export function sessionStateTone(state: SessionDisplayState): SessionStateTone {
  if (state === "running") return "running";
  if (state === "failed") return "danger";
  return state === "offline" || state === "idle" ? "neutral" : "waiting";
}

/** Idle is the resting state and gets no mark; every other state gets its dot. */
export function sessionStateMarked(state: SessionDisplayState): boolean {
  return state !== "idle";
}

export function sessionStateLabel(state: SessionDisplayState, locale: Locale = "zh"): string {
  switch (state) {
    case "waiting-approval":
      return t(locale, "session.waitingApproval");
    case "waiting-answer":
      return t(locale, "session.waitingQuestion");
    case "needs-you":
      return t(locale, "session.waiting");
    case "running":
      return t(locale, "session.running");
    case "failed":
      return t(locale, "session.error");
    case "offline":
      return t(locale, "session.offline");
    case "idle":
      return t(locale, "session.idle");
  }
}
