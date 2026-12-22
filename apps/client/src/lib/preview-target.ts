import type { SessionSummary } from "@linkshell/wire";

/**
 * The session a preview's runtime errors go to: the one it was opened from, else the latest
 * one not archived. An id, so the preview subscribes to this answer, not to every session's update.
 */
export function previewTargetSession(sessions: Readonly<Record<string, Pick<SessionSummary, "id" | "archived" | "updatedAt">>>, sessionId?: string): string | undefined {
  if (sessionId && sessions[sessionId]) return sessionId;
  let latest: Pick<SessionSummary, "id" | "updatedAt"> | undefined;
  for (const session of Object.values(sessions)) {
    if (session.archived) continue;
    if (!latest || session.updatedAt > latest.updatedAt) latest = session;
  }
  return latest?.id;
}
