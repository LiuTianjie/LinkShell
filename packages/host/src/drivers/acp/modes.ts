/** Permission modes whose point is not to be asked (Claude's bypass, Gemini's and Qwen's yolo, TRAE's bypass_permissions, AGY's turbo, Grok's always-approve). */
export const NO_ASK_MODES: ReadonlySet<string> = new Set(["bypassPermissions", "bypass_permissions", "yolo", "turbo", "always-approve", "always_approve"]);

/**
 * A mode's own name. Some agents identify a mode by a URL
 * (`https://…/session-modes#plan`): what says which mode it is comes after
 * the `#`, or is the last segment of the path.
 */
export function modeName(id: string): string {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(id)) return id;
  const fragment = id.indexOf("#");
  const name = fragment >= 0 ? id.slice(fragment + 1) : id.replace(/[?].*$/, "").replace(/\/+$/, "").split("/").pop();
  return name || id;
}

export const isNoAskMode = (id: string): boolean => NO_ASK_MODES.has(modeName(id));
export const isPlanMode = (id: string): boolean => modeName(id) === "plan";
