import type { SessionGoal } from "@linkshell/wire";

/**
 * What the card above the composer shows for a session's goal: the goal while it is being worked
 * on; once it is met, a short note the user can close; nothing after that, or without a goal.
 */
export type GoalBar = "goal" | "done" | undefined;

export function goalBar(goal: SessionGoal | null | undefined, dismissed = false): GoalBar {
  if (!goal) return undefined;
  if (goal.status === "complete") return dismissed ? undefined : "done";
  return "goal";
}

/** What a closed completion note is remembered by: the same goal met again later shows again. */
export function goalDoneKey(sessionId: string, goal: SessionGoal): string {
  return `${sessionId}\n${goal.objective}\n${goal.iterations ?? ""}`;
}
