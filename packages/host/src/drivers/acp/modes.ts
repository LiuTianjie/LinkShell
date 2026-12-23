/** Permission modes whose point is not to be asked (Claude's bypass, Gemini's and Qwen's yolo, TRAE's bypass_permissions, AGY's turbo, Grok's always-approve). */
export const NO_ASK_MODES: ReadonlySet<string> = new Set(["bypassPermissions", "bypass_permissions", "yolo", "turbo", "always-approve", "always_approve"]);
