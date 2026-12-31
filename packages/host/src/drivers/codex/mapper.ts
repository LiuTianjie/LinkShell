import { createHash, type Hash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { unwrapShellCommand } from "@linkshell/wire";
import { sessionGoalSchema } from "@linkshell/wire";
import type {
  ContentBlock,
  PermissionOption,
  PlanEntry,
  Question,
  QuestionAnswer,
  SessionState,
  SessionUpdate,
  StopReason,
  ToolCallContent,
  ToolCallLocation,
  ToolCallStatus,
  ToolDetail,
} from "@linkshell/wire";
import { imageFromPath, inlineImage, MAX_INLINE_IMAGE } from "../images.js";
import { QUESTION_OPTIONS, formContent, formQuestions } from "../../questions.js";
import type { DiscoveredSession, HistoryItem } from "../types.js";
import { arr, obj, str, type Json } from "../../json.js";

// Minimal views of the Codex app-server v2 protocol (`codex app-server
// generate-ts`). Only the fields LinkShell reads are typed; everything else is
// ignored so newer Codex versions keep working.

export interface CodexGitInfo {
  sha?: string | null;
  branch?: string | null;
  originUrl?: string | null;
}

export interface CodexThread {
  source?: unknown;
  originator?: string | null;
  id: string;
  preview?: string;
  name?: string | null;
  cwd: string;
  model?: string | null;
  createdAt: number;
  updatedAt: number;
  /** Unix timestamp (in seconds) used by Codex for sidebar recency ordering; untouched by thread/resume. */
  recencyAt?: number | null;
  status?: { type: string; activeFlags?: string[] };
  /** The thread's file on disk, when the server says where it is. */
  path?: string | null;
  /** The thread this one was forked from (Codex's own fork, wherever it was made). */
  forkedFromId?: string | null;
  /** Optional Git metadata captured by Codex when the thread was created/updated. */
  gitInfo?: CodexGitInfo | null;
  /** Whether the thread uses legacy or paginated rollout history. */
  historyMode?: "legacy" | "paginated";
  turns?: CodexTurn[];
}

export function threadGitInfoOf(thread: Pick<CodexThread, "gitInfo">): CodexGitInfo | undefined {
  const raw = thread.gitInfo;
  if (!raw || typeof raw !== "object") return undefined;
  const sha = typeof raw.sha === "string" && raw.sha.trim() ? raw.sha.trim() : null;
  const branch = typeof raw.branch === "string" && raw.branch.trim() ? raw.branch.trim() : null;
  const originUrl = typeof raw.originUrl === "string" && raw.originUrl.trim() ? raw.originUrl.trim() : null;
  if (!sha && !branch && !originUrl) return undefined;
  return { sha, branch, originUrl };
}

export interface CodexTurn {
  id: string;
  items: Json[];
  itemsView?: "notLoaded" | "summary" | "full";
  status: "completed" | "interrupted" | "failed" | "inProgress";
  error?: { message: string; additionalDetails?: string | null; codexErrorInfo?: unknown } | null;
  startedAt?: number | null;
  completedAt?: number | null;
}

export interface MappedUpdate {
  threadId: string;
  update: SessionUpdate;
  /** Set when this update completes a native item. */
  itemId?: string;
}

/** Per-thread state the mapper needs across notifications. */
type MessagePhase = "commentary" | "partial_answer" | "final_answer";
function messagePhase(value: unknown): MessagePhase | undefined {
  return value === "commentary" || value === "partial_answer" || value === "final_answer" ? value : undefined;
}

export interface CodexThreadState {
  phases?: Map<string, MessagePhase>;
  activeTurnId?: string;
  /** Messages whose text arrived as it was written; one that only arrives whole is sent when it completes. */
  streamed?: Set<string>;
  /** Running SHA-256 digest and char length of uncommitted streamed messages, for retraction and final-text reconciliation. */
  messageStream?: Map<string, { role: "agent" | "thought"; phase?: MessagePhase; plan?: boolean; hash: Hash; length: number }>;
  /** Number of `agentMessage` / `plan` items that reached `item/completed` in the active turn. */
  completedAgentMessages?: number;
  /** Between a review starting and finishing: the instruction Codex gives itself isn't something the user said. */
  reviewing?: boolean;
  /**
   * The thread was joined while this turn was running. A message that had
   * begun before that is reported whole when it completes, not from the part
   * of it that happens to arrive: half a message would stay half.
   */
  midTurn?: boolean;
  /** Items seen starting and not yet finished. A tool that finishes without having been seen to start is reported whole. */
  begun?: Set<string>;
  /** Tool cards opened in the active turn and not yet finished, by item type. */
  openTools?: Map<string, string>;
  /** Output streamed for tools that were already running when the thread was joined mid-turn. */
  joinedUnderWay?: Map<string, string>;
  /** Streaming digest of live command output deltas so completion avoids duplicating identical output. */
  commandStream?: Map<string, { hash: Hash; length: number }>;
}

/**
 * Whether a turn is still running. A server that runs the thread says so; one
 * that only reads it from disk (another process runs it) sees a turn that
 * stopped without an end, which is how it reports an interrupted one too —
 * except that an interrupted turn has the time it ended.
 *
 * `joined`: the thread was read through the server that runs it (it resumed there). That server
 * says `inProgress` of a turn it runs, so a turn without an end in it is one whose process died
 * (a host or app-server killed mid-turn): it can't go on, and nothing in it can be answered.
 */
export function turnUnderWay(turn: CodexTurn | undefined, joined = false): boolean {
  return turn?.status === "inProgress" || (!joined && turnCutOff(turn));
}

/** A turn read back without an end: still running in another process, or cut off when its process died. */
export function turnCutOff(turn: CodexTurn | undefined): boolean {
  return turn?.status === "interrupted" && turn.completedAt == null;
}

/** Codex's own review instruction, recorded as a user message inside the review. */
function isReviewPrompt(item: Json, reviewing: boolean | undefined): boolean {
  return reviewing === true && item.type === "userMessage" && !str(item.clientId) && !str(item.clientUserMessageId);
}

const num = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);

function tokenBreakdown(raw: Json | undefined): Extract<SessionUpdate, { sessionUpdate: "usage_update" }>["tokens"] | undefined {
  if (!raw) return undefined;
  const inputTokens = num(raw.inputTokens) ?? num(raw.input_tokens);
  const outputTokens = num(raw.outputTokens) ?? num(raw.output_tokens);
  const cachedReadTokens = num(raw.cachedInputTokens) ?? num(raw.cached_input_tokens);
  const cachedWriteTokens = num(raw.cacheCreationInputTokens) ?? num(raw.cache_creation_input_tokens);
  const thoughtTokens = num(raw.reasoningOutputTokens) ?? num(raw.reasoning_output_tokens);
  const totalTokens =
    num(raw.totalTokens) ??
    num(raw.total_tokens) ??
    (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);
  if (totalTokens === undefined || inputTokens === undefined || outputTokens === undefined) return undefined;
  return {
    totalTokens,
    inputTokens,
    outputTokens,
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
  };
}

export function threadStateOf(status: CodexThread["status"]): SessionState {
  switch (status?.type) {
    case "active":
      return status.activeFlags?.some((flag) => flag === "waitingOnApproval" || flag === "waitingOnUserInput")
        ? "waiting"
        : "running";
    case "systemError":
      return "error";
    default:
      return "idle";
  }
}

export function threadToDiscovered(thread: CodexThread): DiscoveredSession {
  const activityAt =
    typeof thread.recencyAt === "number" && Number.isFinite(thread.recencyAt) && thread.recencyAt > 0
      ? thread.recencyAt
      : thread.updatedAt;
  return {
    nativeId: thread.id,
    cwd: thread.cwd,
    title: thread.name ?? undefined,
    preview: thread.preview || undefined,
    model: thread.model ?? undefined,
    createdAt: thread.createdAt * 1000,
    updatedAt: activityAt * 1000,
    state: threadStateOf(thread.status),
    forkedFrom: thread.forkedFromId ?? undefined,
  };
}

function stopReasonOf(status: CodexTurn["status"]): StopReason {
  switch (status) {
    case "interrupted":
      return "cancelled";
    case "failed":
      return "error";
    default:
      return "end_turn";
  }
}

function audioContent(url: string | undefined): ContentBlock | undefined {
  if (!url || url.length > MAX_INLINE_IMAGE) return;
  const inline = /^data:(audio\/[\w.+-]+);base64,/.exec(url);
  if (inline) return { type: "audio", mimeType: inline[1]!, data: url.slice(inline[0].length) };
  if (/^https:\/\//i.test(url)) return { type: "audio", mimeType: "audio/*", uri: url };
  return;
}

function userContent(item: Json): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const raw of arr(item.content)) {
    const input = obj(raw);
    if (!input) continue;
    switch (input.type) {
      case "text":
        if (str(input.text)) blocks.push({ type: "text", text: str(input.text)! });
        break;
      case "image": {
        const url = str(input.url);
        if (!url) break;
        const dataUrl = /^data:(image\/[\w.+-]+);base64,([\s\S]+)$/i.exec(url);
        if (dataUrl) {
          // Normalize data URLs through inlineImage so HostStore externalizes >16 KB to BlobStore
          // and oversized blobs are dropped instead of bloating SQLite.
          const image = inlineImage(dataUrl[2], dataUrl[1]);
          blocks.push(image ?? { type: "text", text: "[图片过大，未内联]" });
        } else {
          blocks.push({ type: "image", mimeType: "image/*", uri: url });
        }
        break;
      }
      case "audio": {
        const audio = audioContent(str(input.url));
        blocks.push(audio ?? { type: "text", text: "[音频暂不可用]" });
        break;
      }
      case "localAudio": {
        const path = str(input.path);
        if (path) blocks.push({ type: "resource_link", uri: path, name: path.split(/[\\/]/).pop() || path, mimeType: "audio/*" });
        break;
      }
      case "localImage":
        if (str(input.path)) {
          const rawPath = str(input.path)!;
          let uri: string;
          if (/^[A-Za-z]:[\\/]/.test(rawPath)) {
            uri = `file:///${rawPath.replace(/\\/g, "/")}`;
          } else if (rawPath.startsWith("/")) {
            uri = `file://${rawPath}`;
          } else {
            try {
              uri = pathToFileURL(rawPath).href;
            } catch {
              uri = `file://${rawPath}`;
            }
          }
          blocks.push(imageFromPath(rawPath) ?? { type: "resource_link", uri, name: rawPath });
        }
        break;
      case "skill":
        if (str(input.name)) blocks.push({ type: "resource_link", kind: "skill", uri: str(input.path) ?? `skill:${str(input.name)}`, name: str(input.name)! });
        break;
      case "mention":
        if (str(input.name)) blocks.push({ type: "resource_link", uri: str(input.path) ?? str(input.name)!, name: str(input.name)! });
        break;
      default:
        break;
    }
  }
  return blocks;
}

function commandStatus(status: unknown): ToolCallStatus {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
    case "declined":
    // (Only a collab call can be interrupted: it didn't get to do its work.)
    case "interrupted":
      return "failed";
    default:
      return "in_progress";
  }
}

function patchContent(changes: unknown): ToolCallContent[] {
  const content: ToolCallContent[] = [];
  for (const raw of arr(changes)) {
    const change = obj(raw);
    const path = str(change?.path);
    if (!change || !path) continue;
    const kind = obj(change.kind);
    const type = str(kind?.type);
    content.push({
      type: "patch",
      path,
      change: type === "add" || type === "delete" ? type : "update",
      movePath: str(kind?.move_path) ?? undefined,
      diff: str(change.diff) ?? "",
    });
  }
  return content;
}

function fileChangeTitle(content: ToolCallContent[]): string {
  const paths = content.flatMap((entry) => (entry.type === "patch" ? [entry.path] : []));
  if (paths.length === 0) return "Edit files";
  const names = paths.map((path) => path.split("/").pop() ?? path);
  return names.length <= 2 ? `Edit ${names.join(", ")}` : `Edit ${names[0]} and ${names.length - 1} more files`;
}

function imageContent(data: string | undefined, mimeType: string): ToolCallContent | undefined {
  const image = inlineImage(data, mimeType);
  return image ? { type: "content", content: image } : undefined;
}

function imageFileContent(path: string | undefined): ToolCallContent | undefined {
  const image = imageFromPath(path);
  return image ? { type: "content", content: image } : undefined;
}

/** Preserve the public result blocks in order. The app snapshot and private
 * metadata travel separately and are never flattened into the timeline text. */
function mcpOutput(item: Json): ToolCallContent[] {
  const error = obj(item.error);
  if (error) return str(error.message) ? [{ type: "content", content: { type: "text", text: str(error.message)! } }] : [];
  const out: ToolCallContent[] = [];
  for (const raw of arr(obj(item.result)?.content)) {
    const entry = obj(raw);
    if (!entry) continue;
    const audience = obj(entry.annotations)?.audience;
    if (Array.isArray(audience) && !audience.includes("user")) continue;
    if (entry.type === "image") {
      const image = imageContent(str(entry.data), str(entry.mimeType) ?? "image/png");
      if (image) out.push(image);
    } else if (entry.type === "resource_link" && str(entry.uri)) {
      const mimeType = str(entry.mimeType);
      out.push({ type: "content", content: { type: "resource_link", uri: str(entry.uri)!, name: str(entry.name) ?? str(entry.uri)!, ...(mimeType ? { mimeType } : {}) } });
    } else if (entry.type === "audio") {
      const mimeType = str(entry.mimeType);
      const data = str(entry.data);
      if (data && data.length <= MAX_INLINE_IMAGE && mimeType?.startsWith("audio/")) {
        out.push({ type: "content", content: { type: "audio", data, mimeType } });
      }
    } else if (entry.type === "resource") {
      const resource = obj(entry.resource);
      const uri = str(resource?.uri);
      if (!uri) continue;
      const text = str(resource?.text);
      const blob = str(resource?.blob);
      const mimeType = str(resource?.mimeType);
      out.push({ type: "content", content: { type: "resource", resource: {
        uri, mimeType, ...(text !== undefined ? { text } : {}),
        ...(blob && blob.length <= MAX_INLINE_IMAGE ? { blob } : {}),
      } } });
    } else if (str(entry.text)) {
      out.push({ type: "content", content: { type: "text", text: str(entry.text)! } });
    }
  }
  return out;
}

// ── MCP Apps ─────────────────────────────────────────────────────────

/** What `mcpServerStatus/list` says of a tool, as far as its page goes. */
export interface McpToolDescriptor {
  name: string;
  title?: string;
  description?: string;
  _meta?: Json;
}

/**
 * The descriptor of the tool an `mcpToolCall` item called, when the driver
 * knows it: an item doesn't always say which page its tool has (older Codex,
 * older history).
 */
export type McpToolLookup = (item: Json) => McpToolDescriptor | undefined;

export type McpPage = NonNullable<Extract<ToolDetail, { type: "mcp" }>["app"]>;

/** Only `ui://` resources are pages; Codex's `internal://` templates are its own UI. */
export const isPageUri = (uri: string | undefined): uri is string => typeof uri === "string" && uri.startsWith("ui://");

const displayModeOf = (value: unknown): McpPage["displayMode"] => (value === "inline" || value === "fullscreen" ? value : undefined);

/** The page named in a tool's or a result's metadata, read the way Codex reads it. */
function metaPageUri(meta: Json | undefined): string | undefined {
  const uri = str(obj(meta?.ui)?.resourceUri) ?? str(meta?.["ui/resourceUri"]) ?? str(meta?.["openai/outputTemplate"]);
  return isPageUri(uri) ? uri : undefined;
}

/** The connector a `codex_apps` tool belongs to. */
export function connectorOf(meta: Json | undefined): string | undefined {
  return str(meta?.connector_id) ?? str(obj(meta?._codex_apps)?.connector_id);
}

function page(resourceUri: string, displayMode: McpPage["displayMode"], connector: string | undefined): McpPage {
  return { resourceUri, ...(displayMode ? { displayMode } : {}), ...(connector ? { connector } : {}) };
}

/** A tool's page from its descriptor alone. */
export function descriptorPage(meta: Json | undefined): McpPage | undefined {
  const resourceUri = metaPageUri(meta);
  return resourceUri ? page(resourceUri, displayModeOf(obj(meta?.["openai/ui"])?.preferredModelDisplayMode), connectorOf(meta)) : undefined;
}

/** The page an item names by itself, without its tool's descriptor. */
function itemPageUri(item: Json): string | undefined {
  return [str(obj(item.appContext)?.resourceUri), str(obj(item.mcpAppUi)?.resourceUri)].find(isPageUri);
}

/**
 * The page an MCP tool call has, looked for where Codex looks: the call's app
 * context, the descriptor captured with the call (`mcpAppUi`), the tool's
 * descriptor, the result's metadata, then the legacy field. The first `ui://`
 * one wins.
 */
export function mcpPage(item: Json, lookup?: McpToolLookup): McpPage | undefined {
  const meta = lookup?.(item)?._meta;
  const legacy = str(item.mcpAppResourceUri);
  const resourceUri = itemPageUri(item) ?? metaPageUri(meta) ?? metaPageUri(obj(obj(item.result)?._meta)) ?? (isPageUri(legacy) ? legacy : undefined);
  if (!resourceUri) return undefined;
  const displayMode = displayModeOf(obj(item.mcpAppUi)?.preferredModelDisplayMode) ?? displayModeOf(obj(meta?.["openai/ui"])?.preferredModelDisplayMode);
  return page(resourceUri, displayMode, str(obj(item.appContext)?.connectorId) ?? connectorOf(meta));
}

/** Whether an item names its page itself, so its tool needn't be looked up for it. */
export function itemHasPage(item: Json): boolean {
  return itemPageUri(item) !== undefined || metaPageUri(obj(obj(item.result)?._meta)) !== undefined || isPageUri(str(item.mcpAppResourceUri));
}

/** Above this, a result's structured content or metadata is left out of `rawOutput`; the card's own content is unaffected. */
const MAX_RAW_JSON = 256 * 1024;
/** Inline pictures and files above this are left out of `rawOutput`: the card's content already has the pictures, and the log would keep them twice. */
const MAX_RAW_BINARY = 16 * 1024;

const jsonSize = (value: unknown): number => JSON.stringify(value)?.length ?? 0;

/**
 * An MCP result as Codex returned it, for a page that shows its tool's result
 * (`ui/notifications/tool-result`). `truncated`: something above the limits was
 * left out (an entry's `omitted`: its data).
 */
function mcpRawOutput(result: Json): Record<string, unknown> {
  let truncated = false;
  const content = arr(result.content).map((raw) => {
    const entry = obj(raw);
    if (!entry) return raw;
    if (typeof entry.data === "string" && entry.data.length > MAX_RAW_BINARY) {
      truncated = true;
      const { data: _data, ...rest } = entry;
      return { ...rest, omitted: true };
    }
    const resource = obj(entry.resource);
    if (typeof resource?.blob === "string" && resource.blob.length > MAX_RAW_BINARY) {
      truncated = true;
      const { blob: _blob, ...rest } = resource;
      return { ...entry, resource: { ...rest, omitted: true } };
    }
    return raw;
  });
  const out: Record<string, unknown> = { content };
  for (const key of ["structuredContent", "_meta"] as const) {
    if (result[key] == null) continue;
    if (jsonSize(result[key]) <= MAX_RAW_JSON) out[key] = result[key];
    else truncated = true;
  }
  if (result.isError === true) out.isError = true;
  if (truncated) out.truncated = true;
  return out;
}

function mcpDetail(item: Json, lookup: McpToolLookup | undefined): Extract<ToolDetail, { type: "mcp" }> {
  const app = mcpPage(item, lookup);
  return { type: "mcp", server: str(item.server) ?? "mcp", tool: str(item.tool) ?? "tool", ...(app ? { app } : {}) };
}

/** Dynamic tools return input-shaped blocks, unlike an MCP result's content. */
function dynamicOutput(item: Json): ToolCallContent[] {
  if (!Array.isArray(item.contentItems)) return mcpOutput(item);
  return item.contentItems.flatMap((raw): ToolCallContent[] => {
    const entry = obj(raw);
    if (!entry) return [];
    if (entry.type === "inputText" && str(entry.text)) return [{ type: "content", content: { type: "text", text: str(entry.text)! } }];
    if (entry.type === "inputAudio") {
      const content = audioContent(str(entry.audioUrl));
      return content ? [{ type: "content", content }] : [];
    }
    if (entry.type !== "inputImage") return [];
    const url = str(entry.imageUrl);
    // Keep the same size limit as MCP images; never fetch a tool-supplied URL on the host.
    const match = url?.match(/^data:(image\/[\w.+-]+);base64,([\s\S]+)$/);
    const image = match ? imageContent(match[2], match[1]!) : undefined;
    return image ? [image] : [];
  });
}

/** Drops the `/bin/zsh -lc '…'` wrapper Codex puts around every command. */
export function unwrapShell(command: string): string {
  return unwrapShellCommand(command);
}

/**
 * A readable title and kind for a command, from Codex's own parse of it, with the file or query
 * it is about (the file resolved against the command's directory, so a client can open it).
 */
function describeCommand(item: Json): { title: string; kind: "read" | "search" | "execute"; path?: string; query?: string } {
  const actions = arr(item.commandActions).map(obj).filter((action): action is Json => Boolean(action));
  const command = unwrapShell(str(item.command) ?? "");
  if (actions.length === 1) {
    const action = actions[0]!;
    const named = str(action.path);
    const cwd = str(item.cwd);
    const path = named && cwd && !named.startsWith("/") ? `${cwd.replace(/\/$/, "")}/${named}` : named;
    switch (action.type) {
      case "read":
        return { title: `Read ${str(action.name) ?? named ?? command}`, kind: "read", path };
      case "listFiles":
        return { title: `List ${named ?? "files"}`, kind: "read", path };
      case "search":
        return { title: `Search ${str(action.query) ? `“${str(action.query)}”` : ""}${named ? ` in ${named}` : ""}`.trim(), kind: "search", path, query: str(action.query) };
      default:
        break;
    }
  }
  return { title: command || "Run command", kind: "execute" };
}

const COLLAB_ACTIONS: Record<string, "spawn" | "message" | "wait" | "stop" | "resume" | "list"> = {
  spawnAgent: "spawn",
  sendInput: "message",
  sendMessage: "message",
  followupTask: "message",
  wait: "wait",
  closeAgent: "stop",
  interruptAgent: "stop",
  resumeAgent: "resume",
  listAgents: "list",
};

/** Both native collab calls and desktop activity items can introduce a sub-agent. */
export function spawnedThreads(item: unknown): string[] {
  const record = obj(item);
  if (record?.type === "subAgentActivity" && record.kind === "started") {
    const threadId = str(record.agentThreadId);
    return threadId ? [threadId] : [];
  }
  if (record?.type !== "collabAgentToolCall" || record.tool !== "spawnAgent") return [];
  return arr(record.receiverThreadIds).filter((id): id is string => typeof id === "string");
}

function webSearchInfo(item: Json): { title: string; rawInput: Json; detail: Extract<ToolDetail, { type: "web_search" }> } {
  const action = obj(item.action);
  const actionType = str(action?.type);
  const url = str(action?.url);
  const pattern = str(action?.pattern);
  const queries = arr(action?.queries).filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
  const query = str(item.query) ?? str(action?.query) ?? queries[0];
  let title = query ? `Search: ${query}` : "Web search";
  if (actionType === "openPage" && url) title = `Open: ${url}`;
  else if (actionType === "findInPage" && pattern) title = `Find “${pattern}”${url ? ` in ${url}` : ""}`;
  return {
    title,
    rawInput: { ...(query !== undefined ? { query } : item.query !== undefined ? { query: item.query } : {}), ...(action ? { action } : {}) },
    detail: { type: "web_search", ...(query ? { query } : {}) },
  };
}

/** Updates that open a tool-like item. Returns undefined for non-tool items. */
export function toolStart(item: Json, lookup?: McpToolLookup): Extract<SessionUpdate, { sessionUpdate: "tool_call" }> | undefined {
  const id = str(item.id);
  if (!id) return undefined;
  const base = { sessionUpdate: "tool_call" as const, toolCallId: id };
  switch (item.type) {
    case "commandExecution": {
      const { title, kind, path, query } = describeCommand(item);
      // A compound command can contain several reads/searches. Keep the parser's targets
      // without duplicating the command or transmitting arbitrary fields from a future server.
      const actions = arr(item.commandActions);
      const commandActions = actions.length > 1 ? actions.flatMap((raw) => {
        const action = obj(raw);
        if (!action || !["read", "listFiles", "search"].includes(str(action.type) ?? "")) return [];
        return [{ type: action.type, path: str(action.path) ?? str(action.name), query: str(action.query) }];
      }) : [];
      return {
        ...base,
        title,
        kind,
        status: commandStatus(item.status),
        rawInput: {
          command: unwrapShell(str(item.command) ?? ""), cwd: item.cwd,
          ...(path ? { path } : {}), ...(query ? { query } : {}),
          ...(commandActions.length ? { commandActions } : {}),
        },
      };
    }
    case "fileChange": {
      const content = patchContent(item.changes);
      const locations = content.flatMap((entry) => (entry.type === "patch" ? [{ path: entry.path }] : []));
      return { ...base, title: fileChangeTitle(content), kind: "edit", status: commandStatus(item.status), content, ...(locations.length ? { locations } : {}) };
    }
    case "mcpToolCall":
      return {
        ...base,
        title: `${str(item.server) ?? "mcp"} · ${str(item.tool) ?? "tool"}`,
        kind: "other",
        status: commandStatus(item.status),
        rawInput: item.arguments,
        detail: mcpDetail(item, lookup),
      };
    case "dynamicToolCall":
      return {
        ...base,
        title: str(item.tool) ?? "Tool",
        kind: "other",
        status: commandStatus(item.status),
        rawInput: item.arguments,
      };
    case "webSearch": {
      const search = webSearchInfo(item);
      return {
        ...base,
        title: search.title,
        kind: "fetch",
        status: item.status === undefined ? "in_progress" : commandStatus(item.status),
        rawInput: search.rawInput,
        detail: search.detail,
      };
    }
    case "imageView": {
      const image = imageFileContent(str(item.path));
      return {
        ...base,
        title: `View ${str(item.path)?.split("/").pop() ?? "image"}`,
        kind: "read",
        status: "completed",
        rawInput: { path: item.path },
        locations: str(item.path) ? [{ path: str(item.path)! }] : undefined,
        content: image ? [image] : undefined,
      };
    }
    case "sleep":
      return { ...base, title: "Wait", name: "sleep", kind: "think", status: "completed", rawInput: { durationMs: num(item.durationMs), interruptible: item.interruptible === true } };
    case "contextCompaction":
      return { ...base, title: "Context compacted", kind: "think", status: "completed", detail: { type: "compaction" } };
    case "enteredReviewMode":
    case "exitedReviewMode":
      return {
        ...base,
        title: item.type === "enteredReviewMode" ? "Review started" : "Review finished",
        kind: "think",
        status: "completed",
        rawInput: { review: item.review },
        detail: { type: "review", phase: item.type === "enteredReviewMode" ? "started" : "finished" },
      };
    case "collabAgentToolCall": {
      const action = COLLAB_ACTIONS[str(item.tool) ?? ""] ?? "message";
      return {
        ...base,
        title: str(item.prompt) ? `Sub-agent: ${str(item.prompt)}` : "Sub-agent",
        kind: "other",
        status: item.status === "interrupted" ? "failed" : commandStatus(item.status),
        rawInput: action === "spawn" ? undefined : { agents: item.receiverThreadIds },
        detail: { type: "subagent", action, task: str(item.prompt), model: str(item.model) },
      };
    }
    case "subAgentActivity": {
      // Desktop sub-agents can have only activity items, with no collab call.
      // Later interactions belong to this same agent, not new spawn cards.
      if (item.kind !== "started" || !str(item.agentThreadId)) return undefined;
      const name = str(item.agentPath)?.split("/").filter(Boolean).at(-1);
      return {
        ...base,
        title: name ? `Sub-agent: ${name}` : "Sub-agent",
        kind: "other",
        status: "completed",
        detail: { type: "subagent", action: "spawn", task: name },
      };
    }
    case "imageGeneration":
      return {
        ...base,
        title: "Generate image",
        kind: "other",
        status: commandStatus(item.status),
        rawInput: str(item.revisedPrompt) ? { prompt: item.revisedPrompt } : undefined,
        detail: { type: "image_generation", prompt: str(item.revisedPrompt) },
      };
    default:
      return undefined;
  }
}

/** Updates that close a tool-like item with its final status and output. */
function toolFinish(
  item: Json,
  options: { includeOutput: boolean },
  lookup?: McpToolLookup,
): Extract<SessionUpdate, { sessionUpdate: "tool_call_update" }> | undefined {
  const id = str(item.id);
  if (!id) return undefined;
  if (item.type === "subAgentActivity" && !toolStart(item)) return undefined;
  // A finished item says how it ended. One still `inProgress` here comes from a turn that is over
  // (history leaves out what a running turn still runs): its end never came, it stopped with its turn.
  const update: Extract<SessionUpdate, { sessionUpdate: "tool_call_update" }> = {
    sessionUpdate: "tool_call_update",
    toolCallId: id,
    status: item.status === undefined ? "completed" : commandStatus(item.status) === "in_progress" ? "failed" : commandStatus(item.status),
  };
  switch (item.type) {
    case "exitedReviewMode":
      if (str(item.review)) update.rawInput = { review: item.review };
      break;
    case "commandExecution":
      // Keep only metadata in rawOutput; command stdout travels once via outputDelta/appendOutput/replaceOutput.
      update.rawOutput = { exitCode: num(item.exitCode) ?? null, durationMs: num(item.durationMs) ?? null, declined: item.status === "declined" };
      if (options.includeOutput && str(item.aggregatedOutput)) update.appendOutput = str(item.aggregatedOutput);
      break;
    case "fileChange": {
      const content = patchContent(item.changes);
      const locations = content.flatMap((entry) => (entry.type === "patch" ? [{ path: entry.path }] : []));
      update.content = content;
      if (locations.length) update.locations = locations;
      break;
    }
    case "webSearch": {
      const search = webSearchInfo(item);
      update.title = search.title;
      update.rawInput = search.rawInput;
      update.detail = search.detail;
      break;
    }
    case "mcpToolCall": {
      const content = mcpOutput(item);
      if (content.length > 0) update.content = content;
      if (item.error || obj(item.result)?.isError === true) update.status = "failed";
      const result = obj(item.result);
      if (result) update.rawOutput = mcpRawOutput(result);
      // The result's metadata can name a page the call's card didn't have.
      const detail = mcpDetail(item, lookup);
      if (detail.app) update.detail = detail;
      break;
    }
    case "dynamicToolCall": {
      const content = dynamicOutput(item);
      if (content.length > 0) update.content = content;
      if (item.success === false) update.status = "failed";
      break;
    }
    case "imageGeneration": {
      const image = imageContent(str(item.result), "image/png") ?? imageFileContent(str(item.savedPath));
      if (image) update.content = [image];
      else if (str(obj(item.failure)?.message)) update.content = [{ type: "content", content: { type: "text", text: str(obj(item.failure)?.message)! } }];
      break;
    }
    default:
      break;
  }
  return update;
}

/** Only explicit summaries are meant for the transcript, search and the live activity row. */
function publicSummary(item: Json): string {
  return arr(item.summary).filter((part): part is string => typeof part === "string").join("\n\n");
}

/** One native item as complete history. */
export function itemToHistory(raw: Json, lookup?: McpToolLookup): HistoryItem | undefined {
  const id = str(raw.id);
  if (!id) return undefined;
  switch (raw.type) {
    case "steeringUserMessage":
      if (raw.status !== "accepted" && raw.steerAcknowledged !== true) return undefined;
      return itemToHistory({ ...raw, type: "userMessage", clientId: raw.clientUserMessageId ?? raw.clientId, content: raw.input }, lookup);
    case "userMessage": {
      // A message sent through LinkShell carries the client's id; clients match
      // their optimistic copy by `local-<clientMessageId>` (same as ACP drivers).
      const clientId = str(raw.clientId) ?? str(raw.clientUserMessageId);
      const messageId = clientId ? `local-${clientId}` : id;
      const updates = userContent(raw).map(
        (content): SessionUpdate => ({ sessionUpdate: "user_message_chunk", messageId, content }),
      );
      return updates.length > 0 ? { itemId: id, updates } : undefined;
    }
    case "agentMessage":
    case "plan": {
      const text = str(raw.text) ?? "";
      const phase = messagePhase(raw.phase);
      const questions = asyncQuestions(raw);
      if (!text && !questions?.length) return undefined;
      return {
        itemId: id,
        updates: [
          { sessionUpdate: "agent_message_chunk", messageId: id, ...(phase ? { phase } : {}), ...(raw.type === "plan" ? { proposedPlan: true } : {}), content: { type: "text", text } },
          { sessionUpdate: "ls_message_done", messageId: id, role: "agent", ...(phase ? { phase } : {}), ...(questions ? { questions } : {}) },
        ],
      };
    }
    case "reasoning": {
      const text = publicSummary(raw);
      if (!text) return undefined;
      return {
        itemId: id,
        updates: [
          { sessionUpdate: "agent_thought_chunk", messageId: id, content: { type: "text", text } },
          { sessionUpdate: "ls_message_done", messageId: id, role: "thought" },
        ],
      };
    }
    default: {
      const start = toolStart(raw, lookup);
      if (!start) return undefined;
      const finish = toolFinish(raw, { includeOutput: true }, lookup);
      return { itemId: id, updates: finish ? [start, finish] : [start] };
    }
  }
}

/** `joined`: read through the server that runs the thread (see `turnUnderWay`). */
export function threadToHistory(thread: CodexThread, lookup?: McpToolLookup, joined = false): HistoryItem[] {
  const history: HistoryItem[] = [];
  for (const turn of thread.turns ?? []) {
    // Codex reports turn times in seconds.
    const started = typeof turn.startedAt === "number" ? turn.startedAt : undefined;
    const completed = typeof turn.completedAt === "number" ? turn.completedAt : undefined;
    const ts = started === undefined ? undefined : started < 1e12 ? started * 1000 : started;
    const completedTs = completed === undefined ? undefined : completed < 1e12 ? completed * 1000 : completed;
    const turnEntries: { entry: HistoryItem; finalCandidate: boolean }[] = [];
    let reviewing = false;
    for (const item of turn.items) {
      if (item.type === "enteredReviewMode") reviewing = true;
      else if (item.type === "exitedReviewMode") reviewing = false;
      if (isReviewPrompt(item, reviewing)) continue;
      // Still running (a command in a turn under way): history is what has finished.
      if (item.status === "inProgress" && turnUnderWay(turn, joined)) continue;
      const entry = itemToHistory(item, lookup);
      if (entry) {
        turnEntries.push({
          entry: ts === undefined ? entry : { ...entry, ts },
          finalCandidate: item.type === "agentMessage" || item.type === "plan",
        });
      }
    }
    // Preserve finished-turn completion time on its final answer so clients can show accurate turn duration.
    if (!turnUnderWay(turn, joined) && completedTs !== undefined && (ts === undefined || completedTs >= ts) && turnEntries.length > 1) {
      for (let i = turnEntries.length - 1; i >= 0; i -= 1) {
        if (turnEntries[i]!.finalCandidate) {
          turnEntries[i]!.entry = { ...turnEntries[i]!.entry, ts: completedTs };
          break;
        }
      }
    }
    for (const item of turnEntries) history.push(item.entry);
    if (turn.status === "failed" && turn.error?.message) {
      const errorTs = completedTs ?? ts;
      history.push({
        itemId: `turn-error:${turn.id}`,
        ...(errorTs !== undefined ? { ts: errorTs } : {}),
        updates: [
          {
            sessionUpdate: "ls_error",
            code: errorInfoCode(turn.error.codexErrorInfo) ?? "turn_failed",
            message: turn.error.message,
            hint: turn.error.additionalDetails ?? undefined,
          },
        ],
      });
    }
  }
  return history;
}

/** A spawn returning says nothing about whether its agent is still working. */
export function subagentHistory(thread: CodexThread, lookup?: McpToolLookup, joined = false): HistoryItem[] {
  return (thread.turns ?? []).flatMap((turn) => {
    const ts = (value: number | null | undefined) => value == null ? undefined : value < 1e12 ? value * 1000 : value;
    const history: HistoryItem[] = [{
      itemId: `turn-start:${turn.id}`,
      ts: ts(turn.startedAt),
      updates: [{ sessionUpdate: "ls_turn", state: "started", turnId: turn.id }],
    }, ...threadToHistory({ ...thread, turns: [turn] }, lookup, joined)];
    if (!turnUnderWay(turn, joined)) history.push({
      itemId: `turn-end:${turn.id}`,
      ts: ts(turn.completedAt),
      // (One that never got an end was cut off with its process: no one stopped it.)
      updates: [{ sessionUpdate: "ls_turn", state: "ended", turnId: turn.id, stopReason: turnCutOff(turn) ? "unknown" : stopReasonOf(turn.status) }],
    });
    return history;
  });
}

function planEntries(plan: unknown): PlanEntry[] {
  return arr(plan).flatMap((raw) => {
    const step = obj(raw);
    const content = str(step?.step);
    if (!step || !content) return [];
    const status = step.status === "completed" ? "completed" : step.status === "inProgress" ? "in_progress" : "pending";
    return [{ content, priority: "medium" as const, status }];
  });
}

/** Codex's error info as LinkShell's error codes (the kinds a client words an API failure by). */
const ERROR_CODES: Record<string, string> = {
  serverOverloaded: "overloaded",
  rateLimitExceeded: "rate_limit",
  usageLimitExceeded: "usage_limit_exceeded",
  internalServerError: "server_error",
  unauthorized: "unauthorized",
  badRequest: "bad_request",
  contextWindowExceeded: "context_window_exceeded",
};

function errorInfoCode(info: unknown): string | undefined {
  if (typeof info === "string") return ERROR_CODES[info];
  // { httpConnectionFailed: { httpStatusCode } } and the like: the status says which.
  const variant = obj(info) && Object.values(obj(info)!)[0];
  const status = num(obj(variant)?.httpStatusCode);
  if (status === undefined) return undefined;
  if (status === 429) return "rate_limit";
  if (status === 529 || status === 503) return "overloaded";
  if (status === 401 || status === 403) return "unauthorized";
  if (status >= 500) return "server_error";
  return status >= 400 ? "bad_request" : undefined;
}

/** Items that are text someone wrote; the rest are tools of some kind. */
const MESSAGE_ITEMS = new Set(["userMessage", "agentMessage", "plan", "reasoning"]);

/** Server-wide Codex warnings that may arrive without a `threadId`. */
export function mapGlobalNotice(method: string, rawParams: unknown): Extract<SessionUpdate, { sessionUpdate: "ls_notice" }> | undefined {
  const params = obj(rawParams);
  if (!params) return undefined;
  if (method === "warning") {
    const title = str(params.message);
    return title ? { sessionUpdate: "ls_notice", level: "warning", title } : undefined;
  }
  if (method === "deprecationNotice") {
    const title = str(params.summary);
    return title ? { sessionUpdate: "ls_notice", level: "warning", title, ...(str(params.details) ? { detail: str(params.details) } : {}) } : undefined;
  }
  if (method === "configWarning") {
    const title = str(params.summary);
    if (!title) return undefined;
    const detail = [str(params.path), str(params.details)].filter(Boolean).join("：") || undefined;
    return { sessionUpdate: "ls_notice", level: "warning", title, ...(detail ? { detail } : {}) };
  }
  return undefined;
}

/** Maps one app-server notification to session updates. `lookupFor`: each thread's MCP tool lookup (see `McpToolLookup`). */
export function mapNotification(
  method: string,
  rawParams: unknown,
  stateOf: (threadId: string) => CodexThreadState,
  lookupFor?: (threadId: string) => McpToolLookup | undefined,
): MappedUpdate[] {
  const params = obj(rawParams);
  const threadId = str(params?.threadId);
  if (!params || !threadId) return [];
  const state = stateOf(threadId);
  const lookup = lookupFor?.(threadId);
  const out = (update: SessionUpdate, itemId?: string): MappedUpdate => ({ threadId, update, itemId });
  /** False for a message that was already being written when the thread was joined. */
  const fromItsStart = (itemId: string): boolean => !state.midTurn || state.begun?.has(itemId) === true;
  const recordMessageChunk = (itemId: string, role: "agent" | "thought", delta: string, phase?: MessagePhase, plan = false): void => {
    (state.streamed ??= new Set()).add(itemId);
    const streams = (state.messageStream ??= new Map());
    let entry = streams.get(itemId);
    if (!entry) {
      entry = { role, phase, hash: createHash("sha256"), length: 0 };
      streams.set(itemId, entry);
      if (streams.size > 500) streams.delete(streams.keys().next().value!);
    } else if (phase && !entry.phase) {
      entry.phase = phase;
    }
    if (plan) entry.plan = true;
    entry.hash.update(delta, "utf8");
    entry.length += delta.length;
  };
  /** Retracts uncommitted streamed items discarded by a stream retry, model reroute, or superseding message. */
  const retractUncommitted = (
    predicate?: (id: string, entry: { role: "agent" | "thought"; phase?: MessagePhase; plan?: boolean }) => boolean,
  ): MappedUpdate[] => {
    if (!state.messageStream || state.messageStream.size === 0) return [];
    const retracted: MappedUpdate[] = [];
    for (const [id, entry] of [...state.messageStream.entries()]) {
      if (predicate && !predicate(id, entry)) continue;
      state.messageStream.delete(id);
      state.streamed?.delete(id);
      const phase = entry.phase ?? state.phases?.get(id);
      state.phases?.delete(id);
      state.begun?.delete(id);
      if (entry.role === "agent") {
        retracted.push(
          out({
            sessionUpdate: "agent_message_chunk",
            messageId: id,
            ...(phase ? { phase } : {}),
            content: { type: "text", text: "" },
            replace: true,
          }),
          out({
            sessionUpdate: "ls_message_done",
            messageId: id,
            role: "agent",
            ...(phase ? { phase } : {}),
          }),
        );
      } else {
        retracted.push(
          out({
            sessionUpdate: "agent_thought_chunk",
            messageId: id,
            content: { type: "text", text: "" },
            replace: true,
          }),
          out({
            sessionUpdate: "ls_message_done",
            messageId: id,
            role: "thought",
          }),
        );
      }
    }
    return retracted;
  };

  switch (method) {
    case "thread/goal/updated": {
      const goal = sessionGoalSchema.safeParse(params.goal);
      return goal.success ? [out({ sessionUpdate: "ls_goal", goal: goal.data })] : [];
    }
    case "thread/goal/cleared":
      return [out({ sessionUpdate: "ls_goal", goal: null })];
    case "turn/started": {
      const turn = obj(params.turn);
      state.activeTurnId = str(turn?.id);
      state.midTurn = undefined;
      state.messageStream = undefined;
      state.streamed = undefined;
      state.completedAgentMessages = 0;
      return [out({ sessionUpdate: "ls_turn", state: "started", turnId: state.activeTurnId })];
    }
    case "turn/completed": {
      const turn = obj(params.turn) as unknown as CodexTurn | undefined;
      const updates: MappedUpdate[] = [];
      if ((turn?.status ?? "completed") === "completed") {
        // A reconnect may miss item/completed. Correct a still-open stream
        // from the final snapshot before deciding which drafts to retract.
        const hasCommittedList = Array.isArray(turn?.items) &&
          (turn.itemsView === "full" || (!turn.itemsView && turn.items.length > 0));
        if (state.messageStream?.size && hasCommittedList) {
          for (const raw of turn!.items) {
            const item = obj(raw);
            if (!item) continue;
            const id = str(item.id);
            if (!id || !state.messageStream.has(id) || (item.type !== "agentMessage" && item.type !== "plan")) continue;
            if (typeof item.text !== "string") continue;
            updates.push(...mapNotification("item/completed", { threadId, item }, stateOf, lookupFor));
          }
        }
        const committedIds = hasCommittedList
          ? new Set(turn!.items.map((it) => str(obj(it)?.id)).filter((id): id is string => Boolean(id)))
          : undefined;
        updates.push(
          ...retractUncommitted((id, entry) =>
            entry.role === "thought" ||
            (!entry.plan && entry.phase !== "partial_answer" && entry.phase !== "final_answer" && (state.completedAgentMessages ?? 0) > 0) ||
            (committedIds !== undefined && !committedIds.has(id)),
          ),
        );
      }
      // An interrupted or failed turn can leave tools that never report their end: they stopped with it.
      // A command may be a background terminal that outlives the turn (its end comes later, as a task),
      // so commands stay open; anything that does report later is shown whole with its own status.
      const stopped = turn?.status === "interrupted" || turn?.status === "failed";
      for (const [itemId, type] of state.openTools ?? []) {
        if (!stopped || type === "commandExecution") continue;
        updates.push(out({ sessionUpdate: "tool_call_update", toolCallId: itemId, status: "failed" }));
        state.begun?.delete(itemId);
      }
      state.openTools = undefined;
      state.activeTurnId = undefined;
      state.reviewing = false;
      state.streamed = undefined;
      state.messageStream = undefined;
      state.completedAgentMessages = undefined;
      state.phases = undefined;
      state.midTurn = undefined;
      updates.push(
        out({
          sessionUpdate: "ls_turn",
          state: "ended",
          turnId: turn?.id,
          stopReason: stopReasonOf(turn?.status ?? "completed"),
        }),
      );
      if (turn?.status === "failed" && turn.error?.message) {
        updates.push(
          out(
            {
              sessionUpdate: "ls_error",
              code: errorInfoCode(turn.error.codexErrorInfo) ?? "turn_failed",
              message: turn.error.message,
              hint: turn.error.additionalDetails ?? undefined,
            },
            // The same item the turn's history has, so reading the thread again doesn't repeat it.
            `turn-error:${turn.id}`,
          ),
        );
      }
      return updates;
    }
    case "thread/status/changed":
      return [out({ sessionUpdate: "ls_status", state: threadStateOf(obj(params.status) as CodexThread["status"]) })];
    case "thread/name/updated": {
      const title = str(params.threadName);
      return title ? [out({ sessionUpdate: "session_info_update", title })] : [];
    }
    case "thread/tokenUsage/updated": {
      const usage = obj(params.tokenUsage);
      const last = obj(usage?.last) ?? obj(usage?.last_token_usage);
      const total = obj(usage?.total) ?? obj(usage?.total_token_usage);
      const totalTokens = tokenBreakdown(total);
      const lastTokens = tokenBreakdown(last);
      const tokens = totalTokens ?? lastTokens;
      const scope = totalTokens ? ("session" as const) : ("turn" as const);
      const turnId = str(params.turnId) ?? state.activeTurnId;
      const model = str(usage?.model) ?? str(params.model);
      const accounting = tokens
        ? {
            id: scope === "session" ? `${threadId}:${turnId ?? "session"}:${tokens.totalTokens}` : (turnId ?? `${threadId}:last:${tokens.totalTokens}`),
            scope,
            ...(model ? { model } : {}),
          }
        : undefined;
      return [
        out({
          sessionUpdate: "usage_update",
          // Never fall back to cumulative session totalTokens: usedTokens tracks the current context window.
          usedTokens: num(last?.totalTokens ?? last?.total_tokens),
          contextWindow: num(usage?.modelContextWindow ?? usage?.model_context_window),
          ...(tokens ? { tokens } : {}),
          ...(accounting ? { accounting } : {}),
        }),
      ];
    }
    case "turn/plan/updated": {
      const explanation = str(params.explanation);
      return [out({ sessionUpdate: "plan", entries: planEntries(params.plan), ...(explanation ? { explanation } : {}) })];
    }
    case "model/rerouted": {
      const retracted = retractUncommitted();
      const fromModel = str(params.fromModel);
      const toModel = str(params.toModel);
      const reason = str(params.reason);
      const title = fromModel && toModel ? `模型已切换：${fromModel} → ${toModel}` : toModel ? `模型已切换为 ${toModel}` : "模型已自动切换";
      return [...retracted, out({ sessionUpdate: "ls_notice", level: "warning", title, ...(reason ? { detail: reason } : {}) })];
    }
    // `warning`, `deprecationNotice`, and `configWarning` are ephemeral runtime/config diagnostics
    // (re-emitted on every thread resume), not conversation transcript items; CodexDriver logs them.
    case "warning":
    case "deprecationNotice":
    case "configWarning":
      return [];
    case "hook/started": {
      const run = obj(params.run);
      const id = str(run?.id);
      if (!id) return [];
      const eventName = str(run?.eventName);
      return [
        out({
          sessionUpdate: "tool_call",
          toolCallId: `hook:${id}`,
          title: str(run?.statusMessage) ?? (eventName ? `Hook: ${eventName}` : "Hook"),
          kind: "execute",
          status: "in_progress",
          rawInput: { ...(eventName ? { eventName } : {}), ...(str(run?.sourcePath) ? { sourcePath: str(run?.sourcePath) } : {}) },
        }),
      ];
    }
    case "hook/completed": {
      const run = obj(params.run);
      const id = str(run?.id);
      if (!id) return [];
      const status = run?.status === "failed" || run?.status === "blocked" ? "failed" : "completed";
      const lines = arr(run?.entries).map((entry) => str(obj(entry)?.text)).filter((text): text is string => Boolean(text));
      return [
        out({
          sessionUpdate: "tool_call_update",
          toolCallId: `hook:${id}`,
          status,
          ...(lines.length ? { content: [{ type: "content", content: { type: "text", text: lines.join("\n") } }] } : {}),
          rawOutput: {
            ...(str(run?.status) ? { status: str(run?.status) } : {}),
            ...(run?.durationMs != null ? { durationMs: Number(run.durationMs) } : {}),
            ...(str(run?.statusMessage) ? { statusMessage: str(run?.statusMessage) } : {}),
          },
        }),
      ];
    }
    case "error": {
      const error = obj(params.error);
      // A retry ("Reconnecting... 2/5") keeps the turn going: a warning, which clients fold into one
      // line counting up. The cause stays with it, for a client to tell a busy server from a lost line.
      if (params.willRetry === true) {
        const retracted = retractUncommitted();
        const title = str(error?.message);
        if (!title) return retracted;
        const cause = [errorInfoCode(error?.codexErrorInfo), str(error?.additionalDetails)].filter(Boolean).join(": ");
        return [...retracted, out({ sessionUpdate: "ls_notice", level: "warning", title, ...(cause ? { detail: cause } : {}) })];
      }
      return [
        out({
          sessionUpdate: "ls_error",
          code: errorInfoCode(error?.codexErrorInfo) ?? "agent_error",
          message: str(error?.message) ?? "Codex reported an error",
          hint: str(error?.additionalDetails) ?? undefined,
        }),
      ];
    }
    case "serverRequest/resolved":
      return params.requestId === undefined
        ? []
        : [out({ sessionUpdate: "ls_permission_resolved", requestId: String(params.requestId) })];
    case "item/agentMessage/delta":
    case "item/plan/delta": {
      const itemId = str(params.itemId);
      const delta = str(params.delta);
      if (!itemId || !delta || !fromItsStart(itemId)) return [];
      const retracted = retractUncommitted((id, entry) => id !== itemId && entry.role === "agent" && !entry.plan && entry.phase !== "partial_answer");
      const phase = state.phases?.get(itemId);
      recordMessageChunk(itemId, "agent", delta, phase, method === "item/plan/delta");
      return [
        ...retracted,
        out({
          sessionUpdate: "agent_message_chunk",
          messageId: itemId,
          ...(method === "item/plan/delta" ? { proposedPlan: true } : {}),
          ...(phase ? { phase } : {}),
          content: { type: "text", text: delta },
        }),
      ];
    }
    case "item/reasoning/summaryTextDelta": {
      const itemId = str(params.itemId);
      const delta = str(params.delta);
      if (!itemId || !delta || !fromItsStart(itemId)) return [];
      recordMessageChunk(itemId, "thought", delta);
      return [out({ sessionUpdate: "agent_thought_chunk", messageId: itemId, content: { type: "text", text: delta } })];
    }
    case "item/reasoning/summaryPartAdded": {
      const itemId = str(params.itemId);
      const summaryIndex = num(params.summaryIndex);
      if (!itemId || !summaryIndex || summaryIndex <= 0 || !fromItsStart(itemId)) return [];
      recordMessageChunk(itemId, "thought", "\n\n");
      return [out({ sessionUpdate: "agent_thought_chunk", messageId: itemId, content: { type: "text", text: "\n\n" } })];
    }
    case "item/commandExecution/outputDelta": {
      const itemId = str(params.itemId);
      const delta = str(params.delta);
      // (Without its card, output has nowhere to go: the tool is reported whole when it finishes.)
      if (!itemId || !delta || !state.begun?.has(itemId)) return [];
      if (state.joinedUnderWay?.has(itemId)) {
        state.joinedUnderWay.set(itemId, state.joinedUnderWay.get(itemId)! + delta);
      } else {
        const streams = (state.commandStream ??= new Map());
        let entry = streams.get(itemId);
        if (!entry) {
          entry = { hash: createHash("sha256"), length: 0 };
          streams.set(itemId, entry);
          if (streams.size > 500) streams.delete(streams.keys().next().value!);
        }
        entry.hash.update(delta, "utf8");
        entry.length += delta.length;
      }
      return [out({ sessionUpdate: "tool_call_update", toolCallId: itemId, appendOutput: delta })];
    }
    case "item/fileChange/patchUpdated": {
      const itemId = str(params.itemId);
      if (!itemId || !state.begun?.has(itemId)) return [];
      const content = patchContent(params.changes);
      const locations = content.flatMap((entry) => (entry.type === "patch" ? [{ path: entry.path }] : []));
      return [out({ sessionUpdate: "tool_call_update", toolCallId: itemId, content, ...(locations.length ? { locations } : {}) })];
    }
    case "item/fileChange/outputDelta": {
      const itemId = str(params.itemId);
      const delta = str(params.delta);
      return itemId && delta && state.begun?.has(itemId)
        ? [out({ sessionUpdate: "tool_call_update", toolCallId: itemId, appendOutput: delta })]
        : [];
    }
    case "item/mcpToolCall/progress": {
      const itemId = str(params.itemId);
      const message = str(params.message);
      return itemId && message && state.begun?.has(itemId)
        ? [out({ sessionUpdate: "tool_call_update", toolCallId: itemId, appendOutput: message.endsWith("\n") ? message : `${message}\n` })]
        : [];
    }
    case "item/started": {
      const item = obj(params.item);
      if (!item) return [];
      const itemId = str(item.id);
      const retracted =
        itemId && (item.type === "agentMessage" || item.type === "plan")
          ? retractUncommitted((id, entry) => id !== itemId && entry.role === "agent" && !entry.plan && entry.phase !== "partial_answer")
          : [];
      const phase = messagePhase(item.phase);
      if (item.type === "agentMessage" && phase && itemId) (state.phases ??= new Map()).set(itemId, phase);
      if (itemId) {
        const begun = (state.begun ??= new Set());
        begun.add(itemId);
        // (One that never finishes — its turn was interrupted — would stay for good.)
        if (begun.size > 500) begun.delete(begun.values().next().value!);
      }
      if (item.type === "enteredReviewMode") state.reviewing = true;
      if (isReviewPrompt(item, state.reviewing)) return retracted;
      if (item.type === "userMessage") {
        const history = itemToHistory(item);
        if (!history) return retracted;
        return [
          ...retracted,
          ...history.updates.map((update, index) =>
            out(update, index === history.updates.length - 1 ? history.itemId : undefined),
          ),
        ];
      }
      const start = toolStart(item, lookup);
      // A compaction item carries no status: begun, it is running until its item/completed.
      if (start && (item.type === "contextCompaction" || item.type === "sleep")) start.status = "in_progress";
      if (start && itemId && start.status !== "completed" && start.status !== "failed") (state.openTools ??= new Map()).set(itemId, str(item.type) ?? "");
      return start ? [...retracted, out(start)] : retracted;
    }
    case "item/completed": {
      const item = obj(params.item);
      const itemId = str(item?.id);
      if (!item || !itemId) return [];
      const phase = messagePhase(item.phase) ?? state.phases?.get(itemId);
      state.phases?.delete(itemId);
      state.openTools?.delete(itemId);
      const begun = state.begun?.delete(itemId) === true;
      if (!begun && (state.midTurn || !MESSAGE_ITEMS.has(str(item.type) ?? ""))) {
        // Only its end was seen (it began before the thread was joined, or in
        // a turn that is over): the whole item, as history would have it.
        if (item.type === "enteredReviewMode") state.reviewing = true;
        else if (item.type === "exitedReviewMode") state.reviewing = false;
        const whole = isReviewPrompt(item, state.reviewing) ? undefined : itemToHistory(item, lookup);
        return whole ? whole.updates.map((update, index) => out(update, index === whole.updates.length - 1 ? itemId : undefined)) : [];
      }
      switch (item.type) {
        case "userMessage":
          return [];
        case "agentMessage":
        case "plan": {
          state.completedAgentMessages = (state.completedAgentMessages ?? 0) + 1;
          const questions = asyncQuestions(item);
          const done = out({ sessionUpdate: "ls_message_done", messageId: itemId, role: "agent", ...(phase ? { phase } : {}), ...(questions ? { questions } : {}) }, itemId);
          const stream = state.messageStream?.get(itemId);
          state.messageStream?.delete(itemId);
          const wasStreamed = state.streamed?.delete(itemId) === true || Boolean(stream);
          const fullText = str(item.text);
          const plan = item.type === "plan" ? { proposedPlan: true as const } : {};
          if (!wasStreamed) {
            return fullText || questions?.length ? [out({ sessionUpdate: "agent_message_chunk", messageId: itemId, ...plan, ...(phase ? { phase } : {}), content: { type: "text", text: fullText ?? "" } }), done] : [done];
          }
          if (fullText !== undefined) {
            const matches =
              stream && stream.length === fullText.length &&
              stream.hash.digest("hex") === createHash("sha256").update(fullText, "utf8").digest("hex");
            if (!matches) {
              return [
                out({
                  sessionUpdate: "agent_message_chunk",
                  messageId: itemId,
                  ...plan,
                  ...(phase ? { phase } : {}),
                  content: { type: "text", text: fullText },
                  replace: true,
                }),
                done,
              ];
            }
          }
          return [done];
        }
        case "reasoning": {
          const done = out({ sessionUpdate: "ls_message_done", messageId: itemId, role: "thought" }, itemId);
          const stream = state.messageStream?.get(itemId);
          state.messageStream?.delete(itemId);
          const streamed = state.streamed?.delete(itemId) || !!stream;
          const text = publicSummary(item);
          if (!text || (stream && stream.length === text.length &&
              stream.hash.digest("hex") === createHash("sha256").update(text, "utf8").digest("hex"))) return [done];
          return [out({ sessionUpdate: "agent_thought_chunk", messageId: itemId,
            ...(streamed ? { replace: true } : {}), content: { type: "text", text } }), done];
        }
        default: {
          if (item.type === "exitedReviewMode") state.reviewing = false;
          const streamed = state.joinedUnderWay?.get(itemId);
          state.joinedUnderWay?.delete(itemId);
          const cmdStream = state.commandStream?.get(itemId);
          state.commandStream?.delete(itemId);
          const includeOutput = streamed === "" || (streamed === undefined && cmdStream === undefined);
          const finish = toolFinish(item, { includeOutput }, lookup);
          if (finish && item.type === "commandExecution" && typeof item.aggregatedOutput === "string") {
            if (streamed) {
              if (item.aggregatedOutput !== streamed) finish.replaceOutput = item.aggregatedOutput;
            } else if (cmdStream) {
              const matches =
                cmdStream.length === item.aggregatedOutput.length &&
                cmdStream.hash.digest("hex") === createHash("sha256").update(item.aggregatedOutput, "utf8").digest("hex");
              if (!matches) finish.replaceOutput = item.aggregatedOutput;
            }
          }
          return finish ? [out(finish, itemId)] : [];
        }
      }
    }
    default:
      return [];
  }
}

// ── Approvals ────────────────────────────────────────────────────────

export const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
]);

const DECISION_OPTIONS: PermissionOption[] = [
  { optionId: "accept", name: "Allow", kind: "allow_once" },
  { optionId: "acceptForSession", name: "Allow for this session", kind: "allow_always" },
  { optionId: "decline", name: "Decline", kind: "reject_once" },
  { optionId: "cancel", name: "Decline and stop", kind: "reject_once" },
];

const PERMISSION_OPTIONS: PermissionOption[] = [
  { optionId: "turn", name: "Allow this turn", kind: "allow_once" },
  { optionId: "session", name: "Allow for this session", kind: "allow_always" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

export interface ApprovalRequest {
  threadId: string;
  update: Extract<SessionUpdate, { sessionUpdate: "ls_permission" }>;
  /** Builds the JSON-RPC result for the chosen option. */
  respond(optionId: string): unknown;
  /** For a request with questions: the result that carries the user's answers. */
  answer?: (answers: QuestionAnswer[]) => unknown;
  /** MCP confirmations must be answered before interrupting their pending tool. */
  cancel?: () => unknown;
}

function formatPermissionValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map((item) => formatPermissionValue(item)).filter(Boolean).join(", ");
  if (value && typeof value === "object") {
    const text = JSON.stringify(value);
    return text.length > 300 ? `${text.slice(0, 297)}...` : text;
  }
  return "";
}

/**
 * Formats every requested Codex permission field (filesystem read/write, network hosts/rules,
 * macOS entitlements, and unknown/future keys) so users always see the concrete grant scope.
 */
function formatPermissionScope(requested: Json): { lines: string[]; locations: ToolCallLocation[] } {
  const lines: string[] = [];
  const locations: ToolCallLocation[] = [];
  const seenPaths = new Set<string>();
  const addLocation = (path: string) => {
    const trimmed = path.trim();
    if (!trimmed || seenPaths.has(trimmed)) return;
    seenPaths.add(trimmed);
    locations.push({ path: trimmed });
  };

  for (const [key, rawValue] of Object.entries(requested)) {
    if (rawValue === null || rawValue === undefined || rawValue === false) continue;

    if (key === "fileSystem" || key === "file_system") {
      const fs = obj(rawValue);
      if (fs) {
        const readPaths = arr(fs.read).filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
        const writePaths = arr(fs.write).filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
        if (readPaths.length > 0) {
          for (const path of readPaths) addLocation(path);
          lines.push(`文件读取：${readPaths.join(", ")}`);
        }
        if (writePaths.length > 0) {
          for (const path of writePaths) addLocation(path);
          lines.push(`文件写入：${writePaths.join(", ")}`);
        }
        for (const [subKey, subVal] of Object.entries(fs)) {
          if (subKey === "read" || subKey === "write" || subVal === null || subVal === undefined || subVal === false) continue;
          const formatted = formatPermissionValue(subVal);
          if (formatted) lines.push(`文件系统 (${subKey})：${formatted}`);
        }
      } else {
        const formatted = formatPermissionValue(rawValue);
        if (formatted) lines.push(`文件系统：${formatted}`);
      }
      continue;
    }

    if (key === "network") {
      const net = obj(rawValue);
      if (net) {
        let described = false;
        const allowListKeys = ["hosts", "domains", "allowedHosts", "allowedDomains", "allowed_hosts", "allowed_domains"];
        const denyListKeys = ["deniedHosts", "deniedDomains", "denied_hosts", "denied_domains"];
        const handledKeys = new Set(["enabled", "rules", ...allowListKeys, ...denyListKeys]);
        const allowedHosts = allowListKeys.flatMap((field) =>
          arr(net[field]).filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0),
        );
        const deniedHosts = denyListKeys.flatMap((field) =>
          arr(net[field]).filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0),
        );
        if (allowedHosts.length > 0) {
          lines.push(`网络访问：${[...new Set(allowedHosts)].join(", ")}`);
          described = true;
        }
        if (deniedHosts.length > 0) {
          lines.push(`网络拒绝：${[...new Set(deniedHosts)].join(", ")}`);
          described = true;
        }
        const rules = arr(net.rules).map((rule) => formatPermissionValue(rule)).filter(Boolean);
        if (rules.length > 0) {
          lines.push(`网络规则：${rules.join("; ")}`);
          described = true;
        }
        for (const [subKey, subVal] of Object.entries(net)) {
          if (handledKeys.has(subKey) || subVal === null || subVal === undefined || subVal === false) continue;
          const formatted = formatPermissionValue(subVal);
          if (formatted) {
            lines.push(`网络 (${subKey})：${formatted}`);
            described = true;
          }
        }
        if (net.enabled === true && !described) {
          lines.push("网络访问：允许网络访问");
        }
      } else if (rawValue === true) {
        lines.push("网络访问：允许网络访问");
      } else {
        const formatted = formatPermissionValue(rawValue);
        if (formatted) lines.push(`网络访问：${formatted}`);
      }
      continue;
    }

    if (key === "macos" || key === "macOS") {
      const mac = obj(rawValue);
      if (mac) {
        const parts: string[] = [];
        for (const [subKey, subVal] of Object.entries(mac)) {
          if (subVal === null || subVal === undefined || subVal === false) continue;
          if (subVal === true) {
            parts.push(subKey);
          } else {
            const subObj = obj(subVal);
            const bundles = subObj
              ? [...arr(subObj.bundle_ids), ...arr(subObj.bundleIds)].filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
              : [];
            if (bundles.length > 0) {
              parts.push(`${subKey}=${bundles.join(", ")}`);
            } else {
              const formatted = formatPermissionValue(subVal);
              if (formatted) parts.push(`${subKey}=${formatted}`);
            }
          }
        }
        if (parts.length > 0) lines.push(`macOS 权限：${parts.join("；")}`);
      } else if (rawValue === true) {
        lines.push("macOS 权限：已请求");
      } else {
        const formatted = formatPermissionValue(rawValue);
        if (formatted) lines.push(`macOS 权限：${formatted}`);
      }
      continue;
    }

    const formatted = formatPermissionValue(rawValue);
    if (formatted) lines.push(`${key}：${formatted}`);
  }

  return { lines, locations };
}

export function mapApprovalRequest(method: string, rawParams: unknown, requestId: string): ApprovalRequest | undefined {
  const params = obj(rawParams);
  const threadId = str(params?.threadId);
  if (!params || !threadId || !APPROVAL_METHODS.has(method)) return undefined;
  const toolCallId = str(params.itemId);
  const reason = str(params.reason) ?? undefined;

  if (method === "item/permissions/requestApproval") {
    const requested = obj(params.permissions) ?? {};
    const { lines, locations } = formatPermissionScope(requested);
    const detail = [reason, ...lines].filter(Boolean).join("\n") || undefined;
    return {
      threadId,
      update: {
        sessionUpdate: "ls_permission",
        requestId,
        toolCallId,
        title: "Grant additional permissions",
        detail,
        tool: {
          title: "Permissions",
          kind: "other",
          rawInput: {
            ...(reason ? { reason } : {}),
            permissions: requested,
          },
          locations,
        },
        options: PERMISSION_OPTIONS,
      },
      respond: (optionId) =>
        optionId === "deny"
          ? { permissions: {}, scope: "turn" }
          : { permissions: requested, scope: optionId === "session" ? "session" : "turn" },
    };
  }

  const isCommand = method === "item/commandExecution/requestApproval";
  const decisionMap = new Map<string, unknown>();
  const dynamicOptions: PermissionOption[] = [];
  if (Array.isArray(params.availableDecisions)) {
    const usedIds = new Set<string>();
    const addOption = (baseId: string, name: string, kind: PermissionOption["kind"], decision: unknown) => {
      let optionId = baseId;
      let suffix = 2;
      while (usedIds.has(optionId)) optionId = `${baseId}:${suffix++}`;
      usedIds.add(optionId);
      dynamicOptions.push({ optionId, name, kind });
      decisionMap.set(optionId, decision);
    };
    for (const entry of params.availableDecisions) {
      if (entry === "accept") addOption("accept", "Allow", "allow_once", "accept");
      else if (entry === "acceptForSession") addOption("acceptForSession", "Allow for this session", "allow_always", "acceptForSession");
      else if (entry === "decline") addOption("decline", "Decline", "reject_once", "decline");
      else if (entry === "cancel") addOption("cancel", "Decline and stop", "reject_once", "cancel");
      else {
        const record = obj(entry);
        if (!record) continue;
        const exec = obj(record.acceptWithExecpolicyAmendment);
        if (exec) {
          const parts = arr(exec.execpolicy_amendment).filter((part): part is string => typeof part === "string");
          const preview = parts.join(" ").slice(0, 48);
          addOption("acceptWithExecpolicyAmendment", preview ? `Allow similar (${preview})` : "Allow similar commands", "allow_always", entry);
          continue;
        }
        const netKey = record.applyNetworkPolicyAmendment !== undefined
          ? "applyNetworkPolicyAmendment"
          : record.acceptWithNetworkPolicyAmendment !== undefined
            ? "acceptWithNetworkPolicyAmendment"
            : undefined;
        if (netKey) {
          const net = obj(obj(record[netKey])?.network_policy_amendment);
          const host = str(net?.host);
          const action = str(net?.action);
          const deny = action === "deny";
          const label = deny
            ? (host ? `Deny network: ${host}` : "Deny network host")
            : (host ? `Allow network: ${host}` : "Allow network host");
          addOption(deny ? `${netKey}:deny` : `${netKey}:allow`, label, deny ? "reject_always" : "allow_always", entry);
        }
      }
    }
  }
  const options = dynamicOptions.length > 0 ? dynamicOptions : DECISION_OPTIONS;
  let detail: string | undefined;
  if (isCommand) {
    const command = str(params.command) ? unwrapShell(str(params.command)!) : undefined;
    const cwd = str(params.cwd);
    const net = obj(params.networkApprovalContext);
    const netHost = str(net?.host);
    const netProtocol = str(net?.protocol);
    const netLine = netHost ? `网络访问：${netProtocol ? `${netProtocol}://` : ""}${netHost}` : undefined;
    detail = [command, netLine, cwd ? `目录：${cwd}` : undefined, reason].filter(Boolean).join("\n") || undefined;
  } else {
    const grantRoot = str(params.grantRoot);
    detail = [reason, grantRoot ? `授权写入目录：${grantRoot}` : undefined].filter(Boolean).join("\n") || undefined;
  }
  return {
    threadId,
    update: {
      sessionUpdate: "ls_permission",
      requestId,
      toolCallId,
      title: isCommand ? "Run command" : "Apply file changes",
      detail,
      // Lets a surface that can't show a diff (a notification) tell a command from a file change.
      ...(isCommand ? { tool: { kind: "execute" as const } } : {}),
      options,
    },
    respond: (optionId) => ({ decision: decisionMap.has(optionId) ? decisionMap.get(optionId) : optionId }),
  };
}

export function toCodexInput(content: ContentBlock[]): Json[] {
  return content.flatMap((block): Json[] => {
    switch (block.type) {
      case "text":
        return [{ type: "text", text: block.text, text_elements: [] }];
      case "image":
        if (block.uri) return [{ type: "image", url: block.uri }];
        if (block.data) return [{ type: "image", url: `data:${block.mimeType};base64,${block.data}` }];
        return [];
      case "resource_link": {
        const unwrapFileUri = (raw: string): string => {
          if (!raw.startsWith("file://")) return raw;
          const clean = raw.replace(/[?#].*$/, "");
          const after = clean.slice("file://".length);
          if (/^\/+[A-Za-z]:[\\/]/.test(after)) return after.replace(/^\/+/, "");
          try {
            return fileURLToPath(clean);
          } catch {
            return after;
          }
        };
        if (block.kind === "skill") return [{ type: "skill", name: block.name, path: unwrapFileUri(block.uri) }];
        const path = unwrapFileUri(block.uri);
        return /\.(png|jpe?g|gif|webp|heic)$/i.test(path)
          ? [{ type: "localImage", path }]
          : [{ type: "text", text: `@${path}`, text_elements: [] }];
      }
      case "resource": {
        const { uri, text, blob, mimeType } = block.resource;
        if (typeof text === "string") {
          const ref = uri.startsWith("attachment:")
            ? (() => {
                try {
                  return decodeURIComponent(uri.slice("attachment:".length));
                } catch {
                  return uri.slice("attachment:".length);
                }
              })()
            : uri;
          return [{ type: "text", text: `<context ref="${ref}">\n${text}\n</context>`, text_elements: [] }];
        }
        if (
          typeof blob === "string" &&
          blob.length > 0 &&
          mimeType &&
          /^image\/(png|jpe?g|webp|gif)$/i.test(mimeType.split(";")[0]?.trim() ?? "")
        ) {
          return [{ type: "image", url: `data:${mimeType};base64,${blob}` }];
        }
        if (uri) {
          return [{ type: "text", text: `@${uri}`, text_elements: [] }];
        }
        return [];
      }
      default:
        return [];
    }
  });
}

// ── Questions ────────────────────────────────────────────────────────

/** Requests that ask the user something instead of asking for permission. */
/**
 * The questions Codex Desktop's `request_user_input_async` puts on a message
 * (`delivery: "async"`): the turn goes on, and the user answers whenever with a
 * message that quotes each by its id, `["request_user_input_async", <item id>, <index>]`.
 */
export function asyncQuestions(item: Record<string, unknown>): { id: string; title: string; options: string[] }[] | undefined {
  const id = str(item.id);
  if (!id || item.delivery !== "async") return undefined;
  const questions = arr(item.questions).flatMap((entry, index) => {
    const question = obj(entry);
    const title = str(question?.title);
    if (!title) return [];
    const options = arr(question?.options).filter((option): option is string => typeof option === "string" && option.length > 0);
    return [{ id: JSON.stringify(["request_user_input_async", id, index]), title, options }];
  });
  return questions.length > 0 ? questions : undefined;
}

export const QUESTION_METHODS = new Set(["item/tool/requestUserInput", "mcpServer/elicitation/request"]);

/**
 * Codex asking the user: its own request_user_input tool (questions with
 * options, an own answer, or something secret to type), or an MCP server's
 * form. Not answered: skipped — Codex goes on without an answer.
 */
export function mapQuestionRequest(method: string, rawParams: unknown, requestId: string): ApprovalRequest | undefined {
  const params = obj(rawParams);
  const threadId = str(params?.threadId);
  if (!params || !threadId) return undefined;
  if (method === "item/tool/requestUserInput") {
    const questions = arr(params.questions).flatMap((entry): Question[] => {
      const question = obj(entry);
      const id = str(question?.id);
      const text = str(question?.question);
      if (!id || !text) return [];
      const options = arr(question?.options).flatMap((raw) => {
        const option = obj(raw);
        const label = str(option?.label);
        return label ? [{ value: label, label, description: str(option?.description) ?? undefined }] : [];
      });
      const header = str(question?.header);
      return [
        options.length > 0
          ? { id, header: header ?? undefined, text, kind: "choice", options, other: question?.isOther === true || undefined }
          : { id, header: header ?? undefined, text, kind: "text", secret: question?.isSecret === true || undefined },
      ];
    });
    if (questions.length === 0) return undefined;
    const answered = (answers: QuestionAnswer[]) => ({
      answers: Object.fromEntries(
        answers.flatMap((answer) => {
          // Like Codex's own UI: the picks, then what the user added in their own words.
          const said = [...answer.values.filter(Boolean), ...(answer.other ? [`user_note: ${answer.other}`] : [])];
          return said.length > 0 ? [[answer.id, { answers: said }]] : [];
        }),
      ),
    });
    return {
      threadId,
      update: {
        sessionUpdate: "ls_permission",
        requestId,
        toolCallId: str(params.itemId),
        title: questions.length === 1 ? questions[0]!.text : "Codex 有几个问题",
        options: QUESTION_OPTIONS,
        questions,
      },
      respond: () => answered([]),
      answer: answered,
    };
  }
  if (method === "mcpServer/elicitation/request") {
    const mode = str(params.mode);
    const message = str(params.message);
    const isForm = mode === "form" || mode === "openai/form" || mode === "openaiForm";
    const schema = obj(params.requestedSchema);
    const properties = obj(schema?.properties);
    const server = str(params.serverName);
    const cancel = () => ({ action: "cancel", content: null, _meta: null });
    if (mode === "url") {
      const rawUrl = str(params.url);
      const elicitationId = str(params.elicitationId);
      if (!rawUrl || !elicitationId) return undefined;
      let parsedUrl: URL;
      try { parsedUrl = new URL(rawUrl); } catch { return undefined; }
      if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") return undefined;
      return {
        threadId,
        update: {
          sessionUpdate: "ls_permission",
          requestId,
          toolCallId: str(obj(params._meta)?.callId),
          title: message ?? "打开外部授权页面",
          detail: server ? `来自 MCP 服务 ${server}` : undefined,
          url: { url: rawUrl, elicitationId },
          options: [
            { optionId: "accept", name: "打开授权页面", kind: "allow_once" },
            { optionId: "decline", name: "拒绝", kind: "reject_once" },
            { optionId: "cancel", name: "取消", kind: "reject_once" },
          ],
        },
        respond: (optionId) => ({
          action: optionId === "accept" ? "accept" : optionId === "cancel" ? "cancel" : "decline",
          content: null,
          _meta: null,
        }),
        cancel,
      };
    }
    // Computer Use asks for consent with an empty object schema: no fields to
    // fill in still needs a visible permission card and an explicit response.
    if (isForm && schema?.type === "object" && properties && Object.keys(properties).length === 0 && arr(schema.required).length === 0) {
      return {
        threadId,
        update: {
          sessionUpdate: "ls_permission",
          requestId,
          toolCallId: str(obj(params._meta)?.callId),
          title: message ?? "MCP 服务请求确认",
          detail: server ? `来自 MCP 服务 ${server}` : undefined,
          options: [
            { optionId: "accept", name: "允许一次", kind: "allow_once" },
            { optionId: "decline", name: "拒绝", kind: "reject_once" },
            { optionId: "cancel", name: "拒绝并停止", kind: "reject_once" },
          ],
        },
        respond: (optionId) => optionId === "cancel" ? cancel() : {
          action: optionId === "accept" ? "accept" : "decline",
          content: optionId === "accept" ? {} : null,
          _meta: null,
        },
        cancel,
      };
    }
    const form = isForm ? formQuestions(params.requestedSchema, message) : undefined;
    // A page to open (sign-in for an MCP server) belongs on the computer.
    if (!form) return undefined;
    return {
      threadId,
      update: {
        sessionUpdate: "ls_permission",
        requestId,
        title: message ?? form.questions[0]!.text,
        detail: server ? `来自 MCP 服务 ${server}` : undefined,
        options: QUESTION_OPTIONS,
        questions: form.questions,
      },
      respond: (optionId) => ({ action: optionId === "cancel" ? "cancel" : "decline", content: null, _meta: null }),
      answer: (answers) => ({ action: "accept", content: formContent(form, answers), _meta: null }),
      cancel,
    };
  }
  return undefined;
}

/**
 * An MCP server's request `mapQuestionRequest` has no form for (a sign-in page with no usable
 * address, `openai/userVerification`, a mode added since), on a thread another Codex client has
 * open as well. That client can show it, so the card only says where to finish it: it goes away
 * when that client answers, and nothing is answered from here unless the user chooses to refuse.
 */
export function unshownElicitation(rawParams: unknown, requestId: string): ApprovalRequest | undefined {
  const params = obj(rawParams);
  const threadId = str(params?.threadId);
  if (!params || !threadId) return undefined;
  const server = str(params.serverName);
  const message = str(params.message);
  const cancel = () => ({ action: "cancel", content: null, _meta: null });
  return {
    threadId,
    update: {
      sessionUpdate: "ls_permission",
      requestId,
      toolCallId: str(obj(params._meta)?.callId),
      title: "需要在电脑上完成的 MCP 请求",
      detail: [
        `${server ? `MCP 服务 ${server}` : "一个 MCP 服务"}发来的请求无法在这里显示，请在电脑上的 Codex 中完成；完成后这里会自动继续。`,
        ...(message ? [message] : []),
      ].join("\n"),
      options: [
        { optionId: "decline", name: "拒绝这个请求", kind: "reject_once" },
        { optionId: "cancel", name: "拒绝并停止", kind: "reject_once" },
      ],
    },
    respond: (optionId) => (optionId === "cancel" ? cancel() : { action: "decline", content: null, _meta: null }),
    cancel,
  };
}
