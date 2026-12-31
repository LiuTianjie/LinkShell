interface NotificationChoice {
  optionId: string;
  label: string;
}

/** A command the person can Allow or Deny from the notification; `text` is all of it. */
interface NotificationApproval {
  requestId: string;
  text: string;
  allow: NotificationChoice;
  reject: NotificationChoice;
}

interface NotificationRequest {
  id: string;
  title: string;
  body: string;
  computerKey: string;
  sessionId: string;
  approval?: NotificationApproval;
}

const TITLE_LIMIT = 120;
const BODY_LIMIT = 300;

// Control characters would let a page break the notification's layout.
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f]+/g;
// eslint-disable-next-line no-control-regex
const CONTROLS_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f]+/g;

function text(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  const flat = value.replace(CONTROLS, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

function choice(value: unknown): NotificationChoice | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { optionId, label } = value as Record<string, unknown>;
  const parsed = { optionId: text(optionId, 200), label: text(label, 40) };
  return parsed.optionId && parsed.label ? parsed : undefined;
}

/** Allow is only offered beside the whole command: one that doesn't fit is not cut, it gets no buttons. */
function approval(value: unknown): NotificationApproval | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const command = typeof raw.text === "string" ? raw.text.replace(CONTROLS_EXCEPT_NEWLINE, " ").trim() : "";
  const requestId = text(raw.requestId, 200);
  const allow = choice(raw.allow);
  const reject = choice(raw.reject);
  if (!command || command.length > BODY_LIMIT || !requestId || !allow || !reject) return undefined;
  return { requestId, text: command, allow, reject };
}

/** The page's `{ action: "notify" }` message, bounded; undefined when it can't be shown. */
export function parseNotification(message: Record<string, unknown>): NotificationRequest | undefined {
  const id = text(message.id, 200);
  const title = text(message.title, TITLE_LIMIT);
  const body = text(message.body, BODY_LIMIT);
  const computerKey = text(message.computerKey, 512);
  const sessionId = text(message.sessionId, 512);
  if (!id || !title || !computerKey || !sessionId) return undefined;
  const buttons = approval(message.approval);
  return { id, title, body, computerKey, sessionId, ...(buttons ? { approval: buttons } : {}) };
}

/** What the system is asked to show. Buttons exist on macOS and Windows; elsewhere the text alone. */
export function notificationContent(request: NotificationRequest, platform: NodeJS.Platform) {
  const { title, body, approval: ask } = request;
  if (!ask) return { title, body };
  const actions = [ask.allow, ask.reject].map((entry) => ({ type: "button" as const, text: entry.label }));
  if (platform === "darwin") return { title, subtitle: body, body: ask.text, actions };
  const full = [body, ask.text].filter(Boolean).join("\n");
  return platform === "win32" ? { title, body: full, actions } : { title, body: full };
}

/** The page command for the button pressed (0 allows, 1 denies). */
export function approvalCommand(request: NotificationRequest, actionIndex: number) {
  const ask = request.approval;
  const picked = actionIndex === 0 ? ask?.allow : actionIndex === 1 ? ask?.reject : undefined;
  if (!ask || !picked) return undefined;
  const { computerKey, sessionId } = request;
  return { command: "respond-permission", computerKey, sessionId, requestId: ask.requestId, optionId: picked.optionId };
}

/**
 * A notification is for someone who isn't looking: never while the window is focused and on
 * screen, never when they turned notifications off, never where the system has none.
 */
export function shouldNotify(state: { supported: boolean; enabled: boolean; focused: boolean; visible: boolean }): boolean {
  return state.supported && state.enabled && !(state.focused && state.visible);
}

export function badgeCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(9999, Math.floor(value)));
}
