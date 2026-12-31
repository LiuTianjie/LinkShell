import { permissionChoices, type PendingPermissionSummary, type TextLocale, type ToolCallContent } from "@linkshell/wire";

export interface CommandApproval {
  requestId: string;
  /** Exactly what would run, plus where and why when the agent says. */
  text: string;
  allow: { optionId: string; label: string };
  reject: { optionId: string; label: string };
}

/** What a notification can show whole, on any system. */
const NOTIFIED_LINES = 4;
const NOTIFIED_CHARS = 240;
/** Parameters of a command that don't change what it runs. */
const COMMAND_CONTEXT = new Set(["command", "cmd", "description", "cwd", "workdir", "timeout", "timeout_ms"]);

/**
 * Allow and Deny offered where the request can't be opened (a system notification): only a command,
 * only when all of it fits, and only the once-only choices. Anything with a diff, a plan, a form, a
 * page or other parameters is answered in the app.
 */
export function commandApproval(request: PendingPermissionSummary, locale?: TextLocale): CommandApproval | undefined {
  if (request.url || request.questions?.length) return undefined;
  const { markdown, detail, rawInput, content } = permissionContent(request);
  if (markdown) return undefined;
  const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput as Record<string, unknown> : undefined;
  if (rawInput !== undefined && !input) return undefined;
  if (input && Object.keys(input).some((key) => !COMMAND_CONTEXT.has(key))) return undefined;
  const raw = input?.command ?? input?.cmd;
  const command = Array.isArray(raw) ? raw.join(" ") : typeof raw === "string" ? raw : undefined;
  if (request.tool?.kind !== "execute" && !command) return undefined;
  const shown = detail?.trim();
  const text = command && !shown?.includes(command.trim()) ? [command.trim(), shown].filter(Boolean).join("\n") : shown;
  if (!text || text.length > NOTIFIED_CHARS || text.split("\n").length > NOTIFIED_LINES) return undefined;
  const description = typeof input?.description === "string" ? input.description.trim() : undefined;
  const unseen = content.some((entry) => {
    if (entry.type !== "content" || entry.content.type !== "text") return true;
    const said = entry.content.text.trim();
    return said !== "" && said !== description && !text.includes(said);
  });
  if (unseen) return undefined;
  const choices = permissionChoices(request.options, locale);
  const allow = choices.find((choice) => choice.role === "allow");
  const reject = choices.find((choice) => choice.role === "reject");
  if (!allow || !reject) return undefined;
  return {
    requestId: request.requestId,
    text,
    allow: { optionId: allow.option.optionId, label: allow.label },
    reject: { optionId: reject.option.optionId, label: reject.label },
  };
}

/** Plans are prose; the remaining approval parameters must still be inspectable. */
export function permissionContent(request: PendingPermissionSummary): {
  markdown?: string;
  detail?: string;
  rawInput?: unknown;
  content: ToolCallContent[];
} {
  const tool = request.tool;
  let rawInput = tool?.rawInput;
  let content = tool?.content ?? [];
  const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput as Record<string, unknown> : undefined;
  let markdown = typeof input?.plan === "string" && input.plan.trim() ? input.plan : undefined;
  if (markdown) {
    const { plan: _plan, ...remaining } = input!;
    rawInput = Object.keys(remaining).length ? remaining : undefined;
    content = content.filter((entry) => entry.type !== "content" || entry.content.type !== "text" || entry.content.text.trim() !== markdown!.trim());
  } else if (tool?.kind === "switch_mode") {
    // ACP's Claude adapter sends the proposed plan as Markdown content on the mode switch.
    const parts = content.flatMap((entry) => entry.type === "content" && entry.content.type === "text" ? [entry.content.text] : []);
    const text = parts.join("\n\n");
    if (text.trim()) {
      markdown = text;
      content = content.filter((entry) => entry.type !== "content" || entry.content.type !== "text");
    }
  }
  return {
    markdown,
    detail: markdown && request.detail?.trim() === markdown.trim() ? undefined : request.detail,
    rawInput,
    content,
  };
}
