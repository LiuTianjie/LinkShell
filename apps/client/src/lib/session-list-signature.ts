import type { PromptProgress, SessionView } from "@linkshell/client-core";
import type { SessionSummary } from "@linkshell/wire";

/**
 * Lightweight signature covering only the live-view fields rendered by the session list
 * (state, title, active tool/thinking kind, permissions, goal, running flag). Normal
 * token streaming leaves this unchanged so the list skips rebuilding and re-rendering.
 */
export function homeListLiveSignature(
  sessionsById: Record<string, SessionSummary>,
  views?: Record<string, SessionView>,
  promptProgress?: Record<string, PromptProgress>,
): string {
  if (!views && !promptProgress) return "";
  const parts: string[] = [];
  const pushEntry = (id: string, cached: SessionView | undefined, progress: boolean) => {
    const session = sessionsById[id];
    if (!session) return;
    const view = cached && cached.lastSeq >= session.lastSeq ? cached : undefined;
    let tail = "";
    if (view?.items?.length && !session.activity && (progress || view.turnActive)) {
      for (let i = view.items.length - 1; i >= 0; i--) {
        const item = view.items[i]!;
        if (item.kind === "tool") {
          tail = `t:${item.title}:${item.toolKind ?? ""}`;
          break;
        }
        if (item.kind === "thought") {
          tail = "k";
          break;
        }
        if (item.kind === "agent") {
          tail = "r";
          break;
        }
      }
    }
    const permId = view?.permissions?.[0]?.requestId ?? "";
    const goal = view?.goal ? `${view.goal.status}:${view.goal.objective}` : "";
    parts.push(`${id}|${view && view.lastSeq > session.lastSeq ? 2 : view ? 1 : 0}|${view?.title ?? ""}|${view?.state ?? ""}|${view?.turnActive ? 1 : 0}|${progress ? 1 : 0}|${view?.permissions?.length ?? 0}:${permId}|${tail}|${goal}`);
  };
  if (views) {
    for (const id of Object.keys(views)) {
      pushEntry(id, views[id], Boolean(promptProgress?.[id]));
    }
  }
  if (promptProgress) {
    for (const id of Object.keys(promptProgress)) {
      if (views && id in views) continue;
      pushEntry(id, undefined, true);
    }
  }
  return parts.join("\n");
}
