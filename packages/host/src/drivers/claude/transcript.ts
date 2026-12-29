import { accessSync, closeSync, constants, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { readUserText, sessionGoalSchema, stripHiddenContext, type ContentBlock, type PlanEntry, type SessionUpdate, type ToolCallContent, type ToolDetail, type ToolKind } from "@linkshell/wire";
import { inlineImage } from "../images.js";
import { nestUnder } from "../nesting.js";
import { ClaudeChildIndex, forkOwnLines, isClaudeFork, ownedFile } from "./children.js";
import { obj, str, type Json } from "../../json.js";
import { noteUnknown } from "./unknowns.js";

// Claude Code writes each session to ~/.claude/projects/<encoded cwd>/<id>.jsonl,
// one JSON object per line. Assistant lines are one content block each
// (thinking / text / tool_use) and share the API message id (`msg_…`); tool
// results arrive in later user lines keyed by `tool_use_id`. These are the same
// ids the ACP adapter stamps live, so both views produce the same item ids.

export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

/** Claude's project directory name for a cwd: every non-alphanumeric character becomes "-". */
export function encodeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

// A session doesn't stay in one project folder: `/cd` and entering or leaving
// a worktree move its transcript to the folder of the new directory, and the
// old folder can keep a copy that is no longer written. Claude marks where a
// session lives with a record it writes again every few turns:
//   {"type":"relocated","relocatedCwd":"/new/dir","sessionId":"…"}
// (in a session that never moved it names the session's own directory).

const RELOCATED = Buffer.from('"type":"relocated"');
/** How far back from a transcript's end to look for its last `relocated` record, the first time. */
const RELOCATED_LOOK_BYTES = 8 * 1024 * 1024;
/** Per transcript: how much of it was looked through (whole lines), and the last record found. */
const relocations = new Map<string, { end: number; cwd?: string }>();

function lastRelocation(bytes: Buffer): string | undefined {
  for (let at = bytes.lastIndexOf(RELOCATED); at >= 0; at = at > 0 ? bytes.lastIndexOf(RELOCATED, at - 1) : -1) {
    const start = bytes.lastIndexOf(0x0a, at) + 1;
    const end = bytes.indexOf(0x0a, at);
    // Still being written; the next look reads it whole.
    if (end < 0) continue;
    let line: Json;
    try {
      line = JSON.parse(bytes.toString("utf8", start, end)) as Json;
    } catch {
      continue;
    }
    // (Inside a message, the same words are a tool's data, not Claude's record.)
    if (line.type !== "relocated") continue;
    const cwd = str(line.relocatedCwd);
    if (cwd) return cwd;
    noteUnknown("relocated record without relocatedCwd");
  }
  return undefined;
}

/** The directory the transcript's last `relocated` record names: where Claude says the session lives now. */
export function relocatedCwd(path: string): string | undefined {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return undefined;
  }
  const known = relocations.get(path);
  if (known && size === known.end) return known.cwd;
  // A transcript only grows: what was read stays read, and only what was added is looked at.
  const grown = known && size > known.end ? known : undefined;
  const from = grown ? grown.end : Math.max(0, size - RELOCATED_LOOK_BYTES);
  let bytes: Buffer;
  try {
    bytes = readBytes(path, from, size);
  } catch {
    return known?.cwd;
  }
  const whole = bytes.lastIndexOf(0x0a) + 1;
  const cwd = lastRelocation(bytes.subarray(0, whole)) ?? grown?.cwd;
  if (relocations.size > 1000) relocations.clear();
  relocations.set(path, { end: from + whole, cwd });
  return cwd;
}

/**
 * The session's directory as Claude files the transcript at `path`: the one
 * whose project folder holds it. From its `relocated` record, or (an older
 * Claude writes none) from a message's cwd that files under that folder.
 * Undefined when the transcript names no such directory: the folder's name
 * alone can't be turned back into a path.
 */
export function transcriptCwd(path: string): string | undefined {
  const folder = basename(dirname(path));
  const relocated = relocatedCwd(path);
  if (relocated && encodeProjectDir(relocated) === folder) return relocated;
  try {
    const first = firstCwd(path);
    if (first && encodeProjectDir(first.cwd) === folder) return first.cwd;
    let last: string | undefined;
    for (const match of readTail(path, 256 * 1024).matchAll(/"cwd":"((?:[^"\\]|\\.)*)"/g)) {
      try {
        const cwd = JSON.parse(`"${match[1]}"`) as string;
        if (encodeProjectDir(cwd) === folder) last = cwd;
      } catch {
        // Cut by the start of the read.
      }
    }
    return last;
  } catch {
    return undefined;
  }
}

/**
 * Of a session's transcripts in several project folders, the one Claude writes
 * now. A copy whose last `relocated` record names another folder that has the
 * session too was left behind by a move; of the rest, the one written last.
 */
export function currentTranscript(paths: readonly string[]): string | undefined {
  if (paths.length <= 1) return paths[0];
  const copies = paths.flatMap((path) => {
    try {
      const relocated = relocatedCwd(path);
      return [{ path, folder: basename(dirname(path)), to: relocated === undefined ? undefined : encodeProjectDir(relocated), mtimeMs: statSync(path).mtimeMs }];
    } catch {
      return [];
    }
  });
  const folders = new Set(copies.map((copy) => copy.folder));
  const kept = copies.filter((copy) => copy.to === undefined || copy.to === copy.folder || !folders.has(copy.to));
  // (Each naming another: nothing to go by but the time.)
  const pool = kept.length > 0 ? kept : copies;
  return pool.reduce<(typeof pool)[number] | undefined>((best, copy) => (!best || copy.mtimeMs > best.mtimeMs ? copy : best), undefined)?.path;
}

/** How long one look for a session's transcript serves: a followed session is asked for several times a second. */
const LOCATED_FOR_MS = 1000;
const located = new Map<string, { path: string; at: number }>();

/**
 * The session's transcript: the copy Claude writes now, whichever project
 * folder it is in. `cwd` is where the session was last known to be; it only
 * says which copy to prefer when nothing else tells them apart.
 */
export function findTranscript(configDir: string, sessionId: string, cwd?: string): string | undefined {
  const key = `${configDir}\n${sessionId}`;
  const known = located.get(key);
  if (known && Date.now() - known.at < LOCATED_FOR_MS && existsSync(known.path)) return known.path;
  const projects = join(configDir, "projects");
  const name = `${sessionId}.jsonl`;
  const copies: string[] = [];
  const direct = cwd ? join(projects, encodeProjectDir(cwd), name) : undefined;
  if (direct && existsSync(direct)) copies.push(direct);
  let dirs: string[] = [];
  try {
    dirs = readdirSync(projects);
  } catch {
    // No projects folder (yet): only the direct look counts.
  }
  for (const dir of dirs) {
    const candidate = join(projects, dir, name);
    if (candidate !== direct && existsSync(candidate)) copies.push(candidate);
  }
  const path = currentTranscript(copies);
  // (Not found is never remembered: a new session's first message creates the file at any moment.)
  if (!path) located.delete(key);
  else {
    if (located.size > 2000) located.clear();
    located.set(key, { path, at: Date.now() });
  }
  return path;
}

type TranscriptLocation = { status: "available"; path: string } | { status: "missing" | "unknown" };

function inspectTranscript(path: string): TranscriptLocation {
  try {
    if (!statSync(path).isFile()) return { status: "unknown" };
    accessSync(path, constants.R_OK);
    return { status: "available", path };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { status: code === "ENOENT" ? "missing" : "unknown" };
  }
}

/** One directory scan serves a discovery batch, including sessions moved to another project. */
export class ClaudeTranscriptIndex {
  private snapshot?: { at: number; paths: Map<string, string[]>; complete: boolean };

  constructor(private readonly configDir: string) {}

  invalidate(): void {
    this.snapshot = undefined;
  }

  /** Every transcript: session id → its paths. */
  all(): ReadonlyMap<string, string[]> {
    return this.scan().paths;
  }

  locate(sessionId: string, cwd?: string): TranscriptLocation {
    const direct = cwd ? join(this.configDir, "projects", encodeProjectDir(cwd), `${sessionId}.jsonl`) : undefined;
    const first = direct ? inspectTranscript(direct) : undefined;
    for (let attempt = 0; ; attempt++) {
      const snapshot = this.scan();
      if (first?.status === "available") {
        const paths = snapshot.paths.get(sessionId) ?? [];
        if (!paths.includes(first.path)) snapshot.paths.set(sessionId, [...paths, first.path]);
      }
      let uncertain = first?.status === "unknown" || !snapshot.complete;
      let moved = false;
      const available: string[] = first?.status === "available" ? [first.path] : [];
      for (const path of snapshot.paths.get(sessionId) ?? []) {
        const found = path === direct ? first! : inspectTranscript(path);
        if (path === direct && found.status === "available") continue;
        if (found.status === "available") available.push(found.path);
        uncertain ||= found.status === "unknown";
        moved ||= found.status === "missing";
      }
      // Where the session was last known to be can hold a copy a move left behind (see currentTranscript).
      const current = currentTranscript(available);
      if (current) return { status: "available", path: current };
      // A cached location disappearing may be a move, not a deleted session.
      if (moved && attempt === 0) { this.invalidate(); continue; }
      return { status: uncertain ? "unknown" : "missing" };
    }
  }

  private scan(): NonNullable<ClaudeTranscriptIndex["snapshot"]> {
    if (this.snapshot && Date.now() - this.snapshot.at < 1000) return this.snapshot;
    const snapshot = { at: Date.now(), paths: new Map<string, string[]>(), complete: true };
    const projects = join(this.configDir, "projects");
    try {
      for (const dir of readdirSync(projects, { withFileTypes: true })) {
        if (!dir.isDirectory() && !dir.isSymbolicLink()) continue;
        try {
          for (const entry of readdirSync(join(projects, dir.name), { withFileTypes: true })) {
            if (!entry.name.endsWith(".jsonl")) continue;
            const id = entry.name.slice(0, -6);
            const paths = snapshot.paths.get(id) ?? [];
            paths.push(join(projects, dir.name, entry.name));
            snapshot.paths.set(id, paths);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") snapshot.complete = false;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") snapshot.complete = false;
    }
    this.snapshot = snapshot;
    return snapshot;
  }
}

const FILE_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "NotebookRead"]);

function fileName(path: string | undefined): string {
  return path ? basename(path) : "file";
}

/** A readable title and kind for a Claude Code tool call. */
export function describeClaudeTool(name: string, input: Json): { title: string; kind: ToolKind; detail?: ToolDetail } {
  const path = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path);
  switch (name) {
    case "Read":
    case "NotebookRead":
      return { title: `Read ${fileName(path)}`, kind: "read" };
    case "Write":
      return { title: `Write ${fileName(path)}`, kind: "edit" };
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return { title: `Edit ${fileName(path)}`, kind: "edit" };
    case "Bash":
      return { title: str(input.description) ?? str(input.command) ?? "Run command", kind: "execute" };
    case "Grep":
      return { title: `Search “${str(input.pattern) ?? ""}”${path ? ` in ${fileName(path)}` : ""}`, kind: "search" };
    case "Glob":
      return { title: `Find ${str(input.pattern) ?? "files"}`, kind: "search" };
    case "WebFetch":
      return { title: `Fetch ${str(input.url) ?? ""}`.trim(), kind: "fetch" };
    case "WebSearch":
      return { title: `Search web: ${str(input.query) ?? ""}`.trim(), kind: "fetch", detail: { type: "web_search", query: str(input.query) } };
    case "Task":
    case "Agent":
      return {
        title: `Agent: ${str(input.description) ?? str(input.subagent_type) ?? "task"}`,
        kind: "other",
        detail: {
          type: "subagent",
          action: "spawn",
          task: str(input.description) ?? str(input.prompt),
          agentType: str(input.subagent_type),
          name: str(input.name),
          model: str(input.model),
        },
      };
    case "Workflow":
      return {
        title: `Workflow: ${str(input.name) ?? str(input.description) ?? "工作流"}`,
        kind: "other",
        detail: { type: "subagent", action: "spawn", agentType: "工作流", task: str(input.description) ?? str(input.name), workflow: {} },
      };
    case "SendMessage":
      return {
        title: `Message ${str(input.to) ?? "agent"}`,
        kind: "other",
        detail: { type: "subagent", action: "message", task: str(input.summary) ?? str(input.message) },
      };
    case "TaskStop":
    case "KillShell":
      return { title: name === "TaskStop" ? "Stop agent" : "Stop shell", kind: "other", detail: name === "TaskStop" ? { type: "subagent", action: "stop" } : undefined };
    case "AskUserQuestion": {
      const questions = Array.isArray(input.questions) ? input.questions.flatMap((entry) => str(obj(entry)?.question) ?? []) : [];
      const [text] = questions;
      // (Its input arrives after the call is announced: until then there is nothing to say about it.)
      if (!text) return { title: "Ask a question", kind: "other" };
      return { title: `Ask: ${text}`, kind: "other", detail: { type: "question", text, more: questions.length > 1 ? questions.length - 1 : undefined } };
    }
    case "Skill": {
      const skill = str(input.skill) ?? str(input.command) ?? "skill";
      return { title: `Skill: ${skill}`, kind: "other", detail: { type: "skill", name: skill.replace(/^\//, "") } };
    }
    case "ExitPlanMode":
      return { title: "Approve Plan", kind: "switch_mode" };
    case "EnterPlanMode":
      return { title: "Enter Plan Mode", kind: "switch_mode" };
    default: {
      // MCP tools are named mcp__<server>__<tool>.
      const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
      if (mcp) return { title: `${mcp[1]} · ${mcp[2]}`, kind: "other", detail: { type: "mcp", server: mcp[1]!, tool: mcp[2]! } };
      return { title: name, kind: FILE_TOOLS.has(name) ? "edit" : "other" };
    }
  }
}

function toolContent(name: string, input: Json): ToolCallContent[] | undefined {
  const path = str(input.file_path);
  if (!path) return undefined;
  if (name === "Write" && typeof input.content === "string") {
    return [{ type: "diff", path, oldText: null, newText: input.content }];
  }
  if (name === "Edit" && typeof input.new_string === "string") {
    return [{ type: "diff", path, oldText: str(input.old_string) ?? null, newText: input.new_string }];
  }
  if (name === "MultiEdit" && Array.isArray(input.edits)) {
    return input.edits.flatMap((raw): ToolCallContent[] => {
      const edit = obj(raw);
      return typeof edit?.new_string === "string" ? [{ type: "diff", path, oldText: str(edit.old_string) ?? null, newText: edit.new_string }] : [];
    });
  }
  return undefined;
}

/** The last task list per transcript reader (its `hidden` set), for the updates that only move it on. */
const lastPlans = new WeakMap<Set<string>, { id: string; entries: PlanEntry[] }>();

interface TrackedTask {
  subject: string;
  status: PlanEntry["status"];
  activeForm?: string;
}

interface TaskTracker {
  tasks: Map<string, TrackedTask>;
  pending: Map<string, { name: "TaskCreate" | "TaskUpdate" | "TaskList" | "ExitPlanMode"; input: Json }>;
}

const taskTrackers = new WeakMap<Set<string>, TaskTracker>();

/**
 * Per reader (its `agents` set): Agent calls asked to run in the background. A sub-agent's own
 * transcript doesn't record the launch result's structured form (`toolUseResult.isAsync`), so
 * there the request plus Claude's launch text is what says the call returned before the agent ended.
 */
const backgroundRequests = new WeakMap<Set<string>, Set<string>>();
const ASYNC_LAUNCH = /^Async agent launched\b/;
/** Per reader (its `agents` set): Agent calls that haven't returned yet. */
const agentCalls = new WeakMap<Set<string>, Set<string>>();

type SubagentDetail = Extract<ToolDetail, { type: "subagent" }>;
/**
 * Per reader (its `agents` set): each spawn card's detail, until the agent's end is known. The end
 * goes out as that detail with the agent's `state`, so a client with only the latest card (no turn
 * history, no host record) still knows the agent is over and how it ended.
 */
const spawnDetails = new WeakMap<Set<string>, Map<string, SubagentDetail>>();

/** The detail a spawn card ends with: what it was started with, and how it ended. */
function endedDetail(agents: Set<string> | undefined, call: string, state: "completed" | "failed" | "stopped" | "unknown", keep = false): SubagentDetail | undefined {
  const details = agents && spawnDetails.get(agents);
  const detail = details?.get(call);
  if (!detail) return undefined;
  if (!keep) details!.delete(call);
  return { ...detail, state };
}

/** A background agent's card as it ends when its notification never came (its process is gone). */
export function lostSpawnDetail(agents: Set<string>, call: string): SubagentDetail | undefined {
  return endedDetail(agents, call, "unknown");
}

function taskTrackerOf(reader: Set<string> | undefined): TaskTracker | undefined {
  if (!reader) return undefined;
  let tracker = taskTrackers.get(reader);
  if (!tracker) {
    tracker = { tasks: new Map(), pending: new Map() };
    taskTrackers.set(reader, tracker);
  }
  return tracker;
}

function taskPlanEntries(tasks: Map<string, TrackedTask>): PlanEntry[] {
  return [...tasks.values()].map((task) => ({
    content: task.status === "in_progress" && task.activeForm ? task.activeForm : task.subject,
    status: task.status,
    priority: "medium" as const,
  }));
}

function parseJsonObject(text: string | undefined): Json | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    return obj(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
}

function parseTaskCreateResult(content: unknown, structured: Json | undefined): { id: string; subject?: string } | undefined {
  const fromStructured = obj(structured?.task);
  if (str(fromStructured?.id)) return { id: str(fromStructured?.id)!, subject: str(fromStructured?.subject) };
  const text = resultText(content);
  const fromJson = obj(parseJsonObject(text)?.task);
  if (str(fromJson?.id)) return { id: str(fromJson?.id)!, subject: str(fromJson?.subject) };
  const match = text ? /^Task #(\S+) created successfully:\s*(.+)$/m.exec(text.trim()) : null;
  return match ? { id: match[1]!, subject: match[2]! } : undefined;
}

function parseTaskListResult(content: unknown, structured: Json | undefined): { id: string; subject: string; status: PlanEntry["status"] }[] | undefined {
  const toEntries = (raw: unknown) => {
    if (!Array.isArray(raw)) return undefined;
    const out: { id: string; subject: string; status: PlanEntry["status"] }[] = [];
    for (const item of raw) {
      const task = obj(item);
      const id = str(task?.id);
      const subject = str(task?.subject);
      if (!id || !subject) return undefined;
      const status = task?.status === "completed" || task?.status === "in_progress" ? task.status : "pending";
      out.push({ id, subject, status });
    }
    return out;
  };
  const fromStructured = toEntries(structured?.tasks);
  if (fromStructured) return fromStructured;
  const text = resultText(content);
  const fromJson = toEntries(parseJsonObject(text)?.tasks);
  if (fromJson) return fromJson;
  if (!text) return undefined;
  const trimmed = text.trim();
  if (trimmed === "No tasks found") return [];
  const parsed: { id: string; subject: string; status: PlanEntry["status"] }[] = [];
  for (const row of trimmed.split("\n")) {
    const match = /^#(\S+) \[(pending|in_progress|completed)\] (.+)$/.exec(row.trim());
    if (!match) return undefined;
    const subject = match[3]!.replace(/ \[blocked by [^\]]+\]$/, "").replace(/ \([^()]+\)$/, "");
    parsed.push({ id: match[1]!, subject, status: match[2] as PlanEntry["status"] });
  }
  return parsed.length > 0 ? parsed : undefined;
}

function isTaskUpdateFailure(content: unknown, structured: Json | undefined): boolean {
  if (structured?.success === false) return true;
  const text = resultText(content);
  if (parseJsonObject(text)?.success === false) return true;
  if (!text) return false;
  const trimmed = text.trim();
  return /^Task #\S+ not found$/.test(trimmed) || trimmed === "Failed to delete task";
}

function claudeContextWindow(model: string | undefined): number {
  return model && /(?:\[1m\]|(?:-|_)1m\b)/i.test(model) ? 1_000_000 : 200_000;
}

function webSearchResultContent(content: unknown): { failed: boolean; items: ToolCallContent[] } {
  const errorObj = obj(content);
  if (errorObj?.type === "web_search_tool_result_error") {
    const code = str(errorObj.error_code) ?? "search_error";
    return { failed: true, items: [{ type: "content", content: { type: "text", text: `Web search failed: ${code}` } }] };
  }
  if (!Array.isArray(content)) return { failed: false, items: [] };
  const items: ToolCallContent[] = [];
  let failed = false;
  for (const raw of content) {
    const entry = obj(raw);
    if (!entry) continue;
    if (entry.type === "web_search_tool_result_error") {
      failed = true;
      const code = str(entry.error_code) ?? "search_error";
      items.push({ type: "content", content: { type: "text", text: `Web search failed: ${code}` } });
    } else if (entry.type === "web_search_result" && str(entry.url)) {
      items.push({
        type: "content",
        content: { type: "resource_link", uri: str(entry.url)!, name: str(entry.title) ?? str(entry.url)! },
      });
    }
  }
  return { failed, items };
}

/**
 * The Claude desktop app's task list (its `update_plan` tool, under any MCP server prefix): the
 * whole list (`items`), or a step on from the last one (`advance`, or `done` / `start` by number).
 * It is one list the app keeps under the latest message, worked through across turns, so it keeps
 * one id (the call that began it): moved on, or rewritten while it still has steps to do, it is
 * the same card. A new request's list (`first_task` / `new_task`), or any list after one whose
 * steps were all done, is a card of its own: the finished one stays where it was finished.
 */
function desktopPlan(input: Json, reader: Set<string> | undefined, callId: string): { id: string; entries: PlanEntry[] } | undefined {
  const last = reader && lastPlans.get(reader);
  if (Array.isArray(input.items)) {
    const entries = input.items.flatMap((raw): PlanEntry[] => {
      const item = obj(raw);
      const content = str(item?.content);
      if (!content) return [];
      const status = item?.status === "completed" || item?.status === "in_progress" ? item.status : "pending";
      return [{ content, status, priority: "medium" }];
    });
    const fresh = input.scope === "first_task" || input.scope === "new_task" || !!last?.entries.every((entry) => entry.status === "completed");
    const plan = { id: last && !fresh ? last.id : callId, entries };
    if (reader) lastPlans.set(reader, plan);
    return plan;
  }
  if (!last) return undefined;
  const next = last.entries.map((entry) => ({ ...entry }));
  if (input.advance === true) {
    const current = next.findIndex((entry) => entry.status === "in_progress");
    if (current >= 0) next[current]!.status = "completed";
    const following = next.findIndex((entry, index) => index > current && entry.status === "pending");
    if (following >= 0) next[following]!.status = "in_progress";
  }
  if (Array.isArray(input.done)) for (const number of input.done) if (typeof number === "number" && next[number - 1]) next[number - 1]!.status = "completed";
  if (typeof input.start === "number" && next[input.start - 1]) {
    for (const entry of next) if (entry.status === "in_progress") entry.status = "pending";
    next[input.start - 1]!.status = "in_progress";
  }
  const plan = { id: last.id, entries: next };
  lastPlans.set(reader!, plan);
  return plan;
}

function todoPlan(input: Json): PlanEntry[] | undefined {
  if (!Array.isArray(input.todos)) return undefined;
  return input.todos.flatMap((raw) => {
    const todo = obj(raw);
    const content = str(todo?.content);
    if (!content) return [];
    const status = todo?.status === "completed" || todo?.status === "in_progress" ? todo.status : "pending";
    return [{ content, status, priority: "medium" as const }];
  });
}

/** Images in a tool result (screenshots, image files the agent read). */
function resultImages(content: unknown): ToolCallContent[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((raw) => {
    const block = obj(raw);
    if (block?.type !== "image") return [];
    const source = obj(block.source);
    const image = inlineImage(str(source?.data), str(source?.media_type));
    return image ? [{ type: "content" as const, content: image }] : [];
  });
}

function resultText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((block) => (obj(block)?.type === "text" ? str(obj(block)?.text) ?? "" : ""))
    .filter(Boolean)
    .join("\n");
  return text || undefined;
}

/**
 * A slash command the user typed (`/review`, a skill, a plugin command): Claude
 * records it as tagged text. Returns it as the user wrote it.
 */
function slashCommand(text: string): string | undefined {
  const name = /<command-name>\s*([^<]+?)\s*<\/command-name>/.exec(text)?.[1];
  if (!name) return undefined;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
  const command = name.startsWith("/") ? name : `/${name}`;
  // As in the Claude app: a model switch and a compaction show as what they did, not as a message.
  if (command === "/model" || command === "/compact") return "";
  return args ? `${command} ${args}` : command;
}

/**
 * Claude tells itself a background task (a sub-agent, a background shell)
 * finished by injecting `<task-notification>` as a user message. It's the
 * task's status, not something the user said.
 */
/**
 * A background task finished: its call gets its final status. For an agent
 * started in the background (one of `agents`) that is also the end of its
 * turn, and its report is what the call returned.
 */
function taskNotification(text: string, agents?: Set<string>): SessionUpdate[] | undefined {
  if (!text.trimStart().startsWith("<task-notification>")) return undefined;
  const toolCallId = /<tool-use-id>\s*([^<\s]+)\s*<\/tool-use-id>/.exec(text)?.[1];
  if (!toolCallId) return undefined;
  const status = /<status>\s*([^<\s]+)\s*<\/status>/.exec(text)?.[1];
  const done = status === "completed";
  if (!agents?.delete(toolCallId)) return [{ sessionUpdate: "tool_call_update", toolCallId, status: done ? "completed" : "failed" }];
  const report = /<result>([\s\S]*?)<\/result>/.exec(text)?.[1]?.trim();
  const detail = endedDetail(agents, toolCallId, done ? "completed" : status === "killed" || status === "stopped" ? "stopped" : "failed");
  return [
    {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: done ? "completed" : "failed",
      content: report ? [{ type: "content", content: { type: "text", text: report } }] : undefined,
      ...(detail ? { detail } : {}),
    },
    { sessionUpdate: "ls_turn", state: "ended", parentToolCallId: toolCallId, stopReason: done ? "end_turn" : status === "killed" || status === "stopped" ? "cancelled" : "error" },
  ];
}

/** Slash-command plumbing and interruption markers that aren't real user messages. */
/**
 * After compacting, Claude writes messages it keeps a second time under the
 * ids they already had — the ones just before, and what earlier compactions
 * kept, from anywhere in the transcript. A reader keeps the ids of the lines it
 * has read (`seen`) so those don't count as said or done again.
 */
function repeated(seen: Set<string>, uuid: string | undefined): boolean {
  if (!uuid) return false;
  if (seen.has(uuid)) return true;
  seen.add(uuid);
  return false;
}

/** The context was compacted (`/compact`, or by itself when it ran out): a card saying so, with how much it freed. */
function compaction(line: Json): SessionUpdate[] {
  const uuid = str(line.uuid);
  if (line.subtype !== "compact_boundary" || !uuid || line.isSidechain === true) return [];
  const meta = obj(line.compactMetadata);
  return [
    {
      sessionUpdate: "tool_call",
      toolCallId: `compact:${uuid}`,
      title: "Context compacted",
      kind: "think",
      status: "completed",
      detail: { type: "compaction" },
      rawInput: meta ? { trigger: meta.trigger, preTokens: meta.preTokens, postTokens: meta.postTokens } : undefined,
    },
  ];
}

/**
 * What of a user block to keep: the text without what Claude added for itself (reminders, IDE
 * state, caveats), wherever in the block it is; nothing when that was all of it. Mail from other
 * sessions and agents stays: it is a message of its own.
 */
function keptText(text: string): string | undefined {
  const kept = stripHiddenContext(text, { keepPeers: true });
  if (!kept || kept.startsWith("[Request interrupted by user")) return undefined;
  if (/^<(?:command-|task-notification>)/.test(kept)) return undefined;
  const peer = /<(?:cross-session-message|teammate-message|agent-message)\b/.test(kept);
  return peer || !readUserText(kept).hidden ? kept : undefined;
}

/** A shell command from the prompt (`!`) or a local command's output: in Claude's context, but not answered. */
const unanswered = (text: string) => /^<(?:bash-(?:input|stdout|stderr)|local-command-(?:stdout|stderr))>/.test(text);

/**
 * A message the user typed while Claude was working. Claude folds it into the
 * running turn and records it as a `queued_command` attachment rather than a
 * user line; it's still something the user said.
 */
function queuedPrompt(line: Json, agents?: Set<string>, sidechain = false): TranscriptLineResult {
  const attachment = obj(line.attachment);
  if (attachment?.type !== "queued_command") return { updates: [] };
  // In a sub-agent's file only its background tasks reporting back count: that is how its own background agents end.
  const notifies = attachment.commandMode === "task-notification" && typeof attachment.prompt === "string";
  if (line.isSidechain === true && !(sidechain && notifies)) return { updates: [] };
  const stamp = str(line.timestamp) ? Date.parse(str(line.timestamp)!) : Number.NaN;
  const ts = Number.isFinite(stamp) ? stamp : undefined;
  if (notifies && typeof attachment.prompt === "string") {
    // A background task reporting back; Claude answers it in a turn of its own.
    const notification = taskNotification(attachment.prompt, agents);
    return notification ? { updates: [...notification, { sessionUpdate: "ls_turn", state: "started" }], ts } : { updates: [] };
  }
  if (attachment.commandMode !== undefined && attachment.commandMode !== "prompt") return { updates: [] };
  // Typed by the person, or mail from another session or a sub-agent handing back its report.
  const origin = obj(attachment.origin)?.kind;
  if (origin !== undefined && origin !== "human" && origin !== "peer") return { updates: [] };
  const messageId = str(attachment.source_uuid) ?? str(line.uuid);
  const prompt = attachment.prompt;
  const blocks: ContentBlock[] = [];
  if (typeof prompt === "string") {
    const text = keptText(prompt);
    if (text) blocks.push({ type: "text", text });
  } else if (Array.isArray(prompt)) {
    for (const raw of prompt) {
      const block = obj(raw);
      const text = block?.type === "text" ? keptText(str(block.text) ?? "") : undefined;
      if (text) blocks.push({ type: "text", text });
      if (block?.type === "image") {
        const source = obj(block.source);
        const image = inlineImage(str(source?.data), str(source?.media_type));
        if (image) blocks.push(image);
      }
    }
  }
  return { updates: blocks.map((content) => ({ sessionUpdate: "user_message_chunk" as const, messageId, content })), ts };
}

/**
 * Records Claude keeps for itself, with nothing of the conversation to show
 * (seen up to 2.1.355). One not listed is skipped the same way, and counted:
 * a new Claude may have started saying something there that should be read.
 */
const BOOKKEEPING_RECORDS = new Set([
  "queue-operation", "last-prompt", "agent-name", "file-history-snapshot", "file-history-delta", "atis-latch",
  "api-request", "api-request-shape", "api-request-blob", "api-request-route", "tools-used", "call-started",
  "mode", "permission-mode", "dev-mods", "relocated", "worktree-state", "denial-counts",
  "summary", "progress",
]);

function extractPrUrl(line: Json): string | undefined {
  const pr = obj(line.pr);
  const candidate =
    str(line.prUrl) ??
    str(line.pr_url) ??
    str(line.url) ??
    str(line.prLink) ??
    str(pr?.url) ??
    str(pr?.prUrl);
  if (!candidate) return undefined;
  const trimmed = candidate.trim();
  return /^https?:\/\/\S+$/i.test(trimmed) ? trimmed : undefined;
}

function extractCostUsd(line: Json): number | undefined {
  const nested = obj(line.costState) ?? obj(line.state);
  const rawCostObj = obj(line.cost);
  const candidates: unknown[] = [
    line.totalCostUSD,
    line.totalCostUsd,
    line.total_cost_usd,
    line.costUSD,
    line.costUsd,
    line.cost_usd,
    typeof line.cost === "number" ? line.cost : rawCostObj?.totalCostUSD ?? rawCostObj?.costUsd ?? rawCostObj?.amount,
    nested?.totalCostUSD,
    nested?.totalCostUsd,
    nested?.total_cost_usd,
    nested?.costUSD,
    nested?.costUsd,
    nested?.cost_usd,
  ];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return undefined;
}

export interface TranscriptLineResult {
  updates: SessionUpdate[];
  /** When the line was written (ms). */
  ts?: number;
  /** A title set by /rename or generated by Claude. */
  title?: string;
  /** Official PR URL extracted from Claude's `pr-link` record. */
  prUrl?: string;
  /** Official cumulative session cost in USD extracted from Claude's `cost-state` record. */
  costUsd?: number;
}

/**
 * Converts one transcript line to wire updates. Sub-agent files pass
 * `sidechain`; a reader keeps one `hidden` set per transcript, so a tool that
 * only feeds another view (TodoWrite → the plan) doesn't also show as a call,
 * and one `agents` set: the calls that started an agent in the background and
 * haven't heard back from it.
 */
export function transcriptLine(
  raw: string,
  options: { sidechain?: boolean; hidden?: Set<string>; agents?: Set<string>; seen?: Set<string> } = {},
): TranscriptLineResult {
  let line: Json;
  try {
    line = JSON.parse(raw) as Json;
  } catch {
    return { updates: [] };
  }
  if (options.seen && repeated(options.seen, str(line.uuid))) return { updates: [] };
  switch (line.type) {
    case "custom-title":
      return { updates: [], title: str(line.customTitle) };
    case "ai-title":
      return { updates: [], title: str(line.aiTitle) };
    case "pr-link": {
      if (line.isSidechain === true || options.sidechain) return { updates: [] };
      const stamp = str(line.timestamp) ? Date.parse(str(line.timestamp)!) : Number.NaN;
      const ts = Number.isFinite(stamp) ? stamp : undefined;
      const prUrl = extractPrUrl(line);
      return {
        updates: prUrl ? [{ sessionUpdate: "session_info_update", prUrl }] : [],
        ...(prUrl ? { prUrl } : {}),
        ...(ts !== undefined ? { ts } : {}),
      };
    }
    case "cost-state": {
      if (line.isSidechain === true || options.sidechain) return { updates: [] };
      const stamp = str(line.timestamp) ? Date.parse(str(line.timestamp)!) : Number.NaN;
      const ts = Number.isFinite(stamp) ? stamp : undefined;
      const costUsd = extractCostUsd(line);
      return {
        updates: costUsd !== undefined ? [{ sessionUpdate: "usage_update", cost: { amount: costUsd, currency: "USD" } }] : [],
        ...(costUsd !== undefined ? { costUsd } : {}),
        ...(ts !== undefined ? { ts } : {}),
      };
    }
    case "user":
    case "assistant":
      break;
    case "attachment": {
      const attachment = obj(line.attachment);
      // Claude persists the same Goal check that the runtime reports live.
      // Sub-agent goals belong to their own session, never to the parent's card.
      if (!line.isSidechain && attachment?.type === "goal_status" && typeof attachment.met === "boolean") {
        if (attachment.met && attachment.sentinel === true) return { updates: [{ sessionUpdate: "ls_goal", goal: null }] };
        const goal = sessionGoalSchema.safeParse({
          objective: attachment.condition,
          status: attachment.met ? "complete" : "active",
          iterations: attachment.iterations,
          lastReason: attachment.reason,
          tokensUsed: attachment.tokens,
          timeUsedSeconds: typeof attachment.durationMs === "number" ? attachment.durationMs / 1000 : undefined,
        });
        if (goal.success) return { updates: [{ sessionUpdate: "ls_goal", goal: goal.data }] };
      }
      return queuedPrompt(line, options.agents, options.sidechain);
    }
    case "system":
      return { updates: compaction(line) };
    default:
      if (typeof line.type !== "string" || !BOOKKEEPING_RECORDS.has(line.type)) noteUnknown(`transcript record type ${JSON.stringify(String(line.type).slice(0, 40))}`);
      return { updates: [] };
  }
  // What Claude writes for itself after compacting (the summary it continues from) isn't something the user said.
  if ((line.isSidechain === true && !options.sidechain) || line.isMeta === true || line.isCompactSummary === true) return { updates: [] };
  const stamp = str(line.timestamp) ? Date.parse(str(line.timestamp)!) : Number.NaN;
  const ts = Number.isFinite(stamp) ? stamp : undefined;
  const message = obj(line.message);
  if (!message) return { updates: [] };
  const updates: SessionUpdate[] = [];

  if (line.type === "user") {
    const uuid = str(line.uuid);
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : Array.isArray(message.content) ? message.content : [];
    let userText = false;
    for (const rawBlock of blocks) {
      const block = obj(rawBlock);
      if (!block) continue;
      if (block.type === "text" && typeof block.text === "string") {
        const notification = taskNotification(block.text, options.agents);
        if (notification) {
          updates.push(...notification);
          // Claude answers the notification in a turn of its own.
          userText = true;
          continue;
        }
        const command = slashCommand(block.text);
        if (command !== undefined) {
          if (command) {
            updates.push({ sessionUpdate: "user_message_chunk", messageId: uuid, content: { type: "text", text: command } });
            userText = true;
          }
          continue;
        }
        if (block.text.trimStart().startsWith("[Request interrupted by user")) {
          // Esc at the desk (or a stop from a device): the turn is over.
          updates.push({ sessionUpdate: "ls_turn", state: "ended", stopReason: "cancelled" });
          continue;
        }
        const text = keptText(block.text);
        if (!text) continue;
        updates.push({ sessionUpdate: "user_message_chunk", messageId: uuid, content: { type: "text", text } });
        if (!unanswered(text)) userText = true;
      } else if (block.type === "image") {
        const source = obj(block.source);
        const content: ContentBlock = inlineImage(str(source?.data), str(source?.media_type)) ?? { type: "image", mimeType: str(source?.media_type) ?? "image/*" };
        updates.push({ sessionUpdate: "user_message_chunk", messageId: uuid, content });
        userText = true;
      } else if (block.type === "tool_result" && str(block.tool_use_id)) {
        const toolUseId = str(block.tool_use_id)!;
        const launched = obj(line.toolUseResult ?? line.tool_use_result);
        const tracker = taskTrackerOf(options.hidden);
        const tracked = tracker?.pending.get(toolUseId);
        if (tracked) {
          tracker!.pending.delete(toolUseId);
          if (tracked.name !== "ExitPlanMode") {
            options.hidden?.delete(toolUseId);
            if (block.is_error !== true) {
              if (tracked.name === "TaskCreate") {
                const created = parseTaskCreateResult(block.content, launched);
                const subject = str(tracked.input.subject) ?? created?.subject;
                if (created?.id && subject) {
                  tracker!.tasks.set(created.id, { subject, status: "pending", activeForm: str(tracked.input.activeForm) });
                  updates.push({ sessionUpdate: "plan", entries: taskPlanEntries(tracker!.tasks) });
                }
              } else if (tracked.name === "TaskUpdate" && !isTaskUpdateFailure(block.content, launched)) {
                const taskId = str(tracked.input.taskId);
                if (taskId) {
                  if (tracked.input.status === "deleted") {
                    tracker!.tasks.delete(taskId);
                    updates.push({ sessionUpdate: "plan", entries: taskPlanEntries(tracker!.tasks) });
                  } else {
                    const existing = tracker!.tasks.get(taskId);
                    const subject = str(tracked.input.subject) ?? existing?.subject;
                    if (subject) {
                      const rawStatus = tracked.input.status;
                      const status = rawStatus === "completed" || rawStatus === "in_progress" || rawStatus === "pending"
                        ? rawStatus
                        : (existing?.status ?? "pending");
                      tracker!.tasks.set(taskId, {
                        subject,
                        status,
                        activeForm: str(tracked.input.activeForm) ?? existing?.activeForm,
                      });
                      updates.push({ sessionUpdate: "plan", entries: taskPlanEntries(tracker!.tasks) });
                    }
                  }
                }
              } else if (tracked.name === "TaskList") {
                const listed = parseTaskListResult(block.content, launched);
                if (listed) {
                  const prev = new Map(tracker!.tasks);
                  tracker!.tasks.clear();
                  for (const task of listed) {
                    tracker!.tasks.set(task.id, {
                      subject: task.subject,
                      status: task.status,
                      activeForm: prev.get(task.id)?.activeForm,
                    });
                  }
                  updates.push({ sessionUpdate: "plan", entries: taskPlanEntries(tracker!.tasks) });
                }
              }
            }
            continue;
          }
        }
        if (options.hidden?.delete(toolUseId)) continue;
        const workflow = launched?.status === "async_launched" || launched?.status === "remote_launched";
        const teammate = launched?.status === "teammate_spawned" && (str(launched.agentId) ?? str(launched.agent_id));
        const asyncAgent = launched?.isAsync === true && !!str(launched.agentId);
        const requested = !!options.agents && !!backgroundRequests.get(options.agents)?.delete(toolUseId);
        // A sub-agent's own background agents: a reader that keeps `agents` follows them to their notification.
        const nestedAgent = !!options.sidechain && !!options.agents && (asyncAgent || (!launched && requested && ASYNC_LAUNCH.test(resultText(block.content) ?? "")));
        if (!block.is_error && !launched?.error && (nestedAgent || (!options.sidechain && (teammate || asyncAgent || (workflow && str(launched?.taskId)))))) {
          // An agent started in the background: the call returns at once (with
          // nothing to show) while the agent works on. Its end is a task notification.
          options.agents?.add(toolUseId);
          if (options.agents) agentCalls.get(options.agents)?.delete(toolUseId);
          // A teammate's lifecycle (and its card's state) is ClaudeActivity's to report.
          if (teammate && options.agents) spawnDetails.get(options.agents)?.delete(toolUseId);
          updates.push({ sessionUpdate: "ls_turn", state: "started", parentToolCallId: toolUseId });
          continue;
        }
        // A foreground agent's call returns when the agent is done. Its own transcript need not say so
        // (one that hands back its report ends on that tool call, with no final reply): the result does.
        const foreground = !!options.agents && !!agentCalls.get(options.agents)?.delete(toolUseId);
        if (foreground) updates.push({ sessionUpdate: "ls_turn", state: "ended", parentToolCallId: toolUseId, stopReason: block.is_error === true ? "error" : "end_turn" });
        const detail = foreground ? endedDetail(options.agents, toolUseId, block.is_error === true ? "failed" : "completed") : undefined;
        const text = resultText(block.content);
        const content: ToolCallContent[] = [...(text ? [{ type: "content" as const, content: { type: "text" as const, text } }] : []), ...resultImages(block.content)];
        updates.push({
          sessionUpdate: "tool_call_update",
          toolCallId: toolUseId,
          status: block.is_error === true ? "failed" : "completed",
          content: content.length > 0 ? content : undefined,
          ...(detail ? { detail } : {}),
        });
        if (tracked?.name === "ExitPlanMode" && block.is_error !== true) {
          const planMarkdown = str(tracked.input.plan) ?? str(launched?.plan);
          const planPath = str(tracked.input.planFilePath) ?? str(launched?.filePath);
          if (planMarkdown || planPath) {
            updates.push({
              sessionUpdate: "plan",
              planId: `exit-plan:${toolUseId}`,
              title: "Plan",
              entries: [],
              markdown: planMarkdown ?? null,
              path: planPath ?? null,
            });
          }
        }
      }
    }
    // A real prompt starts a turn; tool results continue one. Each prompt line records the permission mode it was sent under.
    if (userText) updates.push({ sessionUpdate: "ls_turn", state: "started", ...(!options.sidechain && line.permissionMode === "plan" ? { mode: "plan" } : {}) });
    return { updates, ts };
  }

  const messageId = str(message.id) ?? str(line.uuid) ?? "";
  // A request that failed is written as a reply of Claude's own (model "<synthetic>"): it is the
  // error, not something the model said, and goes out as one with Claude's code for it.
  const apiError = line.isApiErrorMessage === true;
  if (apiError) {
    const said = (Array.isArray(message.content) ? message.content : []).map((raw) => str(obj(raw)?.text) ?? "").join("").trim();
    const code = str(line.error);
    if (said) updates.push({ sessionUpdate: "ls_error", code: !code || code === "unknown" ? "api_error" : code, message: said });
  }
  for (const rawBlock of apiError ? [] : Array.isArray(message.content) ? message.content : []) {
    const block = obj(rawBlock);
    if (!block) continue;
    if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
      updates.push({ sessionUpdate: "agent_thought_chunk", messageId, content: { type: "text", text: block.thinking } });
    } else if (block.type === "redacted_thinking") {
      updates.push({ sessionUpdate: "agent_thought_chunk", messageId, content: { type: "text", text: "（思考内容已加密隐藏）" } });
    } else if (block.type === "text" && typeof block.text === "string" && block.text) {
      updates.push({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: block.text } });
    } else if ((block.type === "tool_use" || block.type === "server_tool_use") && str(block.id) && str(block.name)) {
      const toolId = str(block.id)!;
      const rawName = str(block.name)!;
      const toolName = block.type === "server_tool_use" && rawName === "web_search" ? "WebSearch" : rawName;
      const input = obj(block.input) ?? {};
      if (toolName === "TodoWrite" || /(^|__)update_plan$/.test(toolName)) {
        const desktop = toolName === "TodoWrite" ? undefined : desktopPlan(input, options.hidden, toolId);
        const entries = toolName === "TodoWrite" ? todoPlan(input) : desktop?.entries;
        if (entries) updates.push({ sessionUpdate: "plan", entries, ...(desktop ? { planId: desktop.id } : {}) });
        // The plan card is the view; its result line is skipped by id. Without a
        // reader's set (a single line) the call still shows, and closes cleanly.
        if (entries && options.hidden) {
          options.hidden.add(toolId);
          continue;
        }
      }
      if ((toolName === "TaskCreate" || toolName === "TaskUpdate" || toolName === "TaskList") && options.hidden) {
        taskTrackerOf(options.hidden)!.pending.set(toolId, { name: toolName, input });
        options.hidden.add(toolId);
        continue;
      }
      if (toolName === "ExitPlanMode" && options.hidden) {
        taskTrackerOf(options.hidden)!.pending.set(toolId, { name: "ExitPlanMode", input });
      }
      if ((toolName === "Agent" || toolName === "Task") && options.agents) {
        const into = (map: WeakMap<Set<string>, Set<string>>) => {
          let ids = map.get(options.agents!);
          if (!ids) map.set(options.agents!, (ids = new Set()));
          ids.add(toolId);
        };
        into(agentCalls);
        if (input.run_in_background === true) into(backgroundRequests);
      }
      const { title, kind, detail } = describeClaudeTool(toolName, input);
      if ((toolName === "Agent" || toolName === "Task") && options.agents && detail?.type === "subagent") {
        let details = spawnDetails.get(options.agents);
        if (!details) spawnDetails.set(options.agents, (details = new Map()));
        details.set(toolId, detail);
      }
      updates.push({
        sessionUpdate: "tool_call",
        toolCallId: toolId,
        title,
        // Claude's own name for the tool: Grep and Glob, Write and Edit share a kind.
        name: toolName,
        kind,
        detail,
        status: "in_progress",
        rawInput: input,
        content: toolContent(toolName, input),
      });
    } else if (block.type === "web_search_tool_result" && str(block.tool_use_id)) {
      const { failed, items } = webSearchResultContent(block.content);
      updates.push({
        sessionUpdate: "tool_call_update",
        toolCallId: str(block.tool_use_id)!,
        status: failed ? "failed" : "completed",
        content: items.length > 0 ? items : undefined,
      });
    }
  }
  if (!apiError && !options.sidechain && message.stop_reason !== null) {
    const usage = obj(message.usage);
    if (usage) {
      const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0);
      const inputTokens = count(usage.input_tokens);
      const outputTokens = count(usage.output_tokens);
      const cachedReadTokens = typeof usage.cache_read_input_tokens === "number" ? count(usage.cache_read_input_tokens) : undefined;
      const cachedWriteTokens = typeof usage.cache_creation_input_tokens === "number" ? count(usage.cache_creation_input_tokens) : undefined;
      const contextTokens = inputTokens + (cachedReadTokens ?? 0) + (cachedWriteTokens ?? 0);
      const totalTokens = contextTokens + outputTokens;
      if (totalTokens > 0) {
        const model = str(message.model);
        updates.push({
          sessionUpdate: "usage_update",
          usedTokens: contextTokens > 0 ? contextTokens : totalTokens,
          contextWindow: claudeContextWindow(model),
          ...(messageId
            ? {
                accounting: {
                  id: `claude:${messageId}`,
                  scope: "turn",
                  ...(model ? { model } : {}),
                  ...(ts !== undefined ? { timestamp: ts } : {}),
                },
              }
            : {}),
          tokens: {
            totalTokens,
            inputTokens,
            outputTokens,
            ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
            ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
          },
        });
      }
    }
  }
  // Anything but a tool call (or a reply still being written) is the turn's last word.
  const stop = message.stop_reason;
  if (stop === "end_turn" || stop === "stop_sequence") updates.push({ sessionUpdate: "ls_turn", state: "ended", stopReason: "end_turn" });
  else if (stop === "max_tokens" || stop === "refusal") updates.push({ sessionUpdate: "ls_turn", state: "ended", stopReason: stop });
  else if (stop === "model_context_window_exceeded") updates.push({ sessionUpdate: "ls_turn", state: "ended", stopReason: "max_tokens" });
  return { updates, ts };
}

/** Parses a whole transcript file. */
/** When each transcript update happened, for history import. */
export const transcriptTimes = new WeakMap<SessionUpdate, number>();

/**
 * Claude Code keeps each sub-agent's transcript next to the session:
 * `<session>/subagents/agent-<id>.jsonl`. The Agent/Task result links its id
 * to the spawning call; ordinary agents also carry that call in .meta.json.
 * Returns the sub-agents' work as
 * updates nested under those calls (their prompt is the call's own input).
 */
export function readSubagents(transcriptPath: string, index?: ClaudeChildIndex): SessionUpdate[] {
  const root = transcriptPath.replace(/\.jsonl$/, "");
  const dir = join(root, "subagents");
  if (!existsSync(dir)) return [];
  if (!index) {
    index = new ClaudeChildIndex();
    eachLine(transcriptPath, (raw) => index!.observe(raw));
  }
  const updates: SessionUpdate[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.startsWith("agent-") || !file.endsWith(".jsonl")) continue;
    const linked = index.children.get(file.slice(6, -6));
    let parent = linked?.call;
    let meta: Json | undefined;
    try {
      const metaPath = join(dir, file.replace(/\.jsonl$/, ".meta.json"));
      if (ownedFile(root, metaPath)) meta = obj(JSON.parse(readFileSync(metaPath, "utf8")));
      parent ??= str(meta?.toolUseId);
    } catch {
      // A launch result can associate the child before its sidecar exists.
    }
    const transcript = join(dir, file);
    if (!parent || !ownedFile(root, transcript)) continue;
    const hidden = new Set<string>();
    const seen = new Set<string>();
    const agents = new Set<string>();
    const own = isClaudeFork(meta, linked) ? forkOwnLines(parent) : undefined;
    for (const raw of readFileSync(transcript, "utf8").split("\n")) {
      if (!raw.trim() || (own && !own(raw))) continue;
      const result = transcriptLine(raw, { sidechain: true, hidden, seen, agents });
      for (const update of result.updates) {
        const nested = nestChildUpdate(update, parent);
        if (!nested) continue;
        if (result.ts !== undefined) transcriptTimes.set(nested, result.ts);
        updates.push(nested);
      }
    }
  }
  // Parallel sub-agents: one timeline, in time order (sort is stable within each).
  return updates.sort((a, b) => (transcriptTimes.get(a) ?? 0) - (transcriptTimes.get(b) ?? 0));
}

/**
 * One of a sub-agent's updates, under the call that spawned it. What already names its own parent
 * (an agent this sub-agent started in the background) keeps it. The spawning call itself is the
 * parent transcript's: a copy of it in the child (a fork's launch) would nest the call under itself.
 */
export function nestChildUpdate(update: SessionUpdate, parent: string): SessionUpdate | undefined {
  if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && update.toolCallId === parent) return undefined;
  return "parentToolCallId" in update && update.parentToolCallId ? update : nestUnder(update, parent);
}

/**
 * Updates from several child transcripts, read one file after another, in time order. One without
 * a time keeps its place after the update before it (or goes last, as `mergeByTime` places it).
 * Unsorted, a later file's start lands after an earlier file's end: a nested agent's turn reads as
 * started again after it finished.
 */
export function byTime(updates: SessionUpdate[]): SessionUpdate[] {
  let last = Number.POSITIVE_INFINITY;
  const keyed = updates.map((update, index) => {
    last = transcriptTimes.get(update) ?? last;
    return { update, index, ts: last };
  });
  return keyed.sort((a, b) => a.ts - b.ts || a.index - b.index).map((entry) => entry.update);
}

/** Interleaves sub-agent updates into the session's by time, keeping each list's order. */
export function mergeByTime(main: SessionUpdate[], nested: SessionUpdate[]): SessionUpdate[] {
  if (nested.length === 0) return main;
  const out: SessionUpdate[] = [];
  let j = 0;
  let lastMain = Number.NEGATIVE_INFINITY;
  for (const update of main) {
    const ts = transcriptTimes.get(update) ?? lastMain;
    while (j < nested.length && (transcriptTimes.get(nested[j]!) ?? Number.POSITIVE_INFINITY) < ts) out.push(nested[j++]!);
    out.push(update);
    lastMain = ts;
  }
  while (j < nested.length) out.push(nested[j++]!);
  return out;
}

/** What a session is set to, as its transcript shows: each reply records the model and effort it ran with, each prompt the permission mode. */
export interface ObservedSettings {
  model?: string;
  effort?: string;
  /** Claude's permission mode id ("default", "acceptEdits", "plan", "bypassPermissions", …). */
  mode?: string;
  fast?: boolean;
}

/** The settings one transcript line shows, read from parsed JSON fields rather than raw regexes. */
export function settingsOf(raw: string): ObservedSettings | undefined {
  // Fast pre-filter skips parsing unrelated progress/system lines.
  if (
    !raw.includes('"type":"assistant"') &&
    !raw.includes('"type":"user"') &&
    !raw.includes('"type": "assistant"') &&
    !raw.includes('"type": "user"')
  ) {
    return undefined;
  }
  let parsed: Json;
  try {
    parsed = JSON.parse(raw) as Json;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.isSidechain === true) return undefined;
  if (parsed.type === "assistant") {
    const message = obj(parsed.message);
    const model = str(message?.model) ?? str(parsed.model);
    if (!model || model === "<synthetic>") return undefined;
    const effort = str(message?.effort) ?? str(parsed.effort);
    const speed = str(obj(message?.usage)?.speed) ?? str(parsed.speed);
    return { model, effort, fast: speed ? speed === "fast" : undefined };
  }
  if (parsed.type === "user") {
    const mode = str(parsed.permissionMode);
    return mode ? { mode } : undefined;
  }
  return undefined;
}

/** `next` laid over `current`, leaving out what `next` doesn't say; undefined when nothing changed. */
export function mergeSettings(current: ObservedSettings, next: ObservedSettings | undefined): ObservedSettings | undefined {
  if (!next) return undefined;
  let merged: ObservedSettings | undefined;
  for (const key of ["model", "effort", "mode", "fast"] as const) {
    if (next[key] !== undefined && next[key] !== current[key]) merged = { ...(merged ?? current), [key]: next[key] };
  }
  return merged;
}

export function readTranscript(path: string, options: { includeSubagents?: boolean; onLine?: (raw: string) => void } = {}): {
  updates: SessionUpdate[];
  title?: string;
  prUrl?: string;
  costUsd?: number;
  size: number;
  settings: ObservedSettings;
  agents: Set<string>;
  /** The ids of its lines, for whoever reads on from `size`. */
  seen: Set<string>;
} {
  let title: string | undefined;
  let prUrl: string | undefined;
  let costUsd: number | undefined;
  let settings: ObservedSettings = {};
  const updates: SessionUpdate[] = [];
  const hidden = new Set<string>();
  const agents = new Set<string>();
  const seen = new Set<string>();
  const children = new ClaudeChildIndex();
  const size = eachLine(path, (raw) => {
    if (!raw.trim()) return;
    options.onLine?.(raw);
    if (options.includeSubagents !== false) children.observe(raw);
    const result = transcriptLine(raw, { hidden, agents, seen });
    // The latest reply and prompt say what the session is using.
    settings = mergeSettings(settings, settingsOf(raw)) ?? settings;
    if (result.ts !== undefined) for (const update of result.updates) transcriptTimes.set(update, result.ts);
    updates.push(...result.updates);
    if (result.title) title = result.title;
    if (result.prUrl) prUrl = result.prUrl;
    if (result.costUsd !== undefined) costUsd = result.costUsd;
  });
  return {
    updates: mergeByTime(updates, options.includeSubagents === false ? [] : readSubagents(path, children)),
    title,
    ...(prUrl ? { prUrl } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    settings,
    size,
    agents,
    seen,
  };
}

/**
 * Calls `onLine` for every complete line of a file, reading it a piece at a
 * time (a long session's transcript runs to hundreds of MB). Returns how many
 * bytes those lines take: where a tail picks up.
 */
function eachLine(path: string, onLine: (line: string) => void): number {
  const fd = openSync(path, "r");
  const buffer = Buffer.alloc(4 * 1024 * 1024);
  const decoder = new StringDecoder("utf8");
  let carry = "";
  let consumed = 0;
  try {
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      const text = carry + decoder.write(buffer.subarray(0, read));
      const end = text.lastIndexOf("\n");
      if (end < 0) {
        carry = text;
        continue;
      }
      carry = text.slice(end + 1);
      const lines = text.slice(0, end + 1);
      consumed += Buffer.byteLength(lines);
      for (const line of lines.split("\n")) onLine(line);
    }
  } finally {
    closeSync(fd);
  }
  return consumed;
}

/**
 * Where a fork "through the turn of `itemId`" ends: the uuid of the last
 * message of that turn. The item is a reply's message id or a prompt's uuid;
 * when it isn't in the transcript, `turn` (counted from 1) names the turn.
 */
export function turnEndUuid(path: string, itemId: string, turn: number): string | undefined {
  let current = 0;
  let picked: number | undefined;
  const lastOfTurn: (string | undefined)[] = [];
  eachLine(path, (raw) => {
    if (!raw.trim() || raw.includes('"isSidechain":true')) return;
    if (!/"type":"(user|assistant)"/.test(raw)) return;
    let line: { type?: string; uuid?: string; message?: { id?: string } };
    try {
      line = JSON.parse(raw) as typeof line;
    } catch {
      return;
    }
    if (line.type !== "user" && line.type !== "assistant") return;
    const starts = transcriptLine(raw).updates.some((update) => update.sessionUpdate === "ls_turn" && update.state === "started" && !update.parentToolCallId);
    if (starts) current += 1;
    if (line.uuid) lastOfTurn[current] = line.uuid;
    if (line.uuid === itemId || line.message?.id === itemId) picked = current;
  });
  return lastOfTurn[picked ?? turn];
}

/** The last `bytes` of a file, as text (the first line may be partial). */
export function readTail(path: string, bytes: number): string {
  const size = statSync(path).size;
  return readRange(path, Math.max(0, size - bytes), size);
}

function readRange(path: string, start: number, end: number): string {
  return readBytes(path, start, end).toString("utf8");
}

function readBytes(path: string, start: number, end: number): Buffer {
  if (end <= start) return Buffer.alloc(0);
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(end - start);
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, start + read);
      if (n === 0) break;
      read += n;
    }
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/** How much of a transcript's start Claude's session list (the Agent SDK) reads for the session's cwd. */
const LISTED_HEAD_BYTES = 64 * 1024;
/** How far into a transcript to look for its cwd: the SDK's own bound for looking through one. */
const CWD_SCAN_BYTES = 16 * 1024 * 1024;
const CWD_KEY = Buffer.from('"cwd":"');

/** The first cwd a transcript names, found as the SDK finds it, and the byte just past it. */
export function firstCwd(path: string, limit = CWD_SCAN_BYTES): { cwd: string; end: number } | undefined {
  const size = statSync(path).size;
  // Usually the first message has it; one with a large picture can put it megabytes in.
  for (const bytes of [LISTED_HEAD_BYTES, 1024 * 1024, limit]) {
    const start = readBytes(path, 0, Math.min(size, bytes));
    const at = start.indexOf(CWD_KEY);
    if (at >= 0) {
      let end = at + CWD_KEY.length;
      // (`"` and `\` never occur inside a multibyte UTF-8 character.)
      while (end < start.length && start[end] !== 0x22) end += start[end] === 0x5c ? 2 : 1;
      if (end < start.length) {
        try {
          return { cwd: JSON.parse(`"${start.toString("utf8", at + CWD_KEY.length, end)}"`) as string, end: end + 1 };
        } catch {
          return undefined;
        }
      }
    }
    if (bytes >= size) break;
  }
  return undefined;
}

/**
 * Transcripts whose cwd lies past what Claude's session list reads, so the
 * list can't place their sessions and the adapter leaves them out: a first
 * prompt with a large picture or paste does it. Remembered per file, since a
 * transcript only grows and what its start says stays.
 */
export class ClaudeLateCwds {
  private readonly known = new Map<string, { size: number; cwd?: string; settled: boolean }>();

  /** The cwd of the transcript at `path`, `size` bytes long, when the list can't find it. */
  get(path: string, size: number): string | undefined {
    const known = this.known.get(path);
    if (known && (known.settled ? size >= known.size : size === known.size)) return known.cwd;
    let found: ReturnType<typeof firstCwd>;
    try {
      found = firstCwd(path);
    } catch {
      return undefined;
    }
    const cwd = found && found.end > LISTED_HEAD_BYTES ? found.cwd : undefined;
    // None yet can mean its first message is still being written.
    this.known.set(path, { size, cwd, settled: !!found || size >= CWD_SCAN_BYTES });
    return cwd;
  }
}

/** How much of what a tail last read it keeps, to find the same place in the file's copy after a move. */
const ANCHOR_BYTES = 64;
/** A tail asks where its transcript is again after this many polls in which nothing was added. */
const RELOCATE_AFTER_IDLE_POLLS = 5;

/**
 * Follows a transcript from a byte offset by polling (Claude only appends).
 * `locate` is retried until the file exists, for sessions with no messages yet,
 * and asked again when the file stops growing, disappears or says the session
 * moved: Claude then writes the session's copy in another project folder.
 */
export class TranscriptTail {
  private offset: number;
  private hasIncomplete = false;
  private timer?: ReturnType<typeof setInterval>;
  private paused = false;
  private path?: string;
  /** While catching up after a pause: lines not to emit. */
  private skip?: (line: string) => boolean;
  /** While paused: how far `writtenMeanwhile` has looked. */
  private looked = 0;
  /** The bytes just before `offset`, as read. */
  private anchor: Buffer = Buffer.alloc(0);
  private idlePolls = 0;
  private relocate = false;

  constructor(
    private readonly options: {
      locate: () => string | undefined;
      offset: number;
      onLine: (line: string) => void;
      /** The transcript is followed in another file from now on (the session moved). */
      onMoved?: (path: string) => void;
      pollMs?: number;
    },
  ) {
    this.offset = options.offset;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.poll(), this.options.pollMs ?? 400);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Stops emitting (the remote driver is writing); see `resumeSkipping` and `resumeAtEnd`. */
  pause(): void {
    this.poll();
    this.paused = true;
    this.looked = this.offset;
  }

  /** While paused: whether a line `match` recognises was written since the pause (or since the last look). */
  writtenMeanwhile(match: (line: string) => boolean): boolean {
    if (!this.paused) return false;
    const path = this.resolve();
    if (!path) return false;
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      this.relocate = true;
      return false;
    }
    if (size <= this.looked) {
      this.idle();
      return false;
    }
    this.idlePolls = 0;
    const bytes = readBytes(path, this.looked, size);
    const end = bytes.lastIndexOf(0x0a);
    if (end < 0) return false;
    // Advance only to the last complete newline byte so multi-byte UTF-8 sequences are never split.
    this.looked += end + 1;
    return bytes.subarray(0, end).toString("utf8").split("\n").some(match);
  }

  /**
   * Resumes after `pause`: what was written meanwhile is emitted, except the
   * lines `skip` recognises (the remote driver's own, already shown live).
   */
  resumeSkipping(skip: (line: string) => boolean): void {
    if (!this.paused) return;
    this.paused = false;
    this.skip = skip;
    this.poll();
    // A line still being written when we looked gets the same check once it's whole.
    this.skip = this.hasIncomplete ? skip : undefined;
  }

  resumeAtEnd(): void {
    const path = this.resolve();
    try {
      this.offset = path ? statSync(path).size : this.offset;
    } catch {
      // Gone this moment (moved with the session): the next poll looks for it again.
      this.relocate = true;
    }
    this.anchor = Buffer.alloc(0);
    this.hasIncomplete = false;
    this.paused = false;
  }

  /** Reads whatever is new right now. */
  poll(): void {
    if (this.paused) return;
    const path = this.resolve();
    if (!path) return;
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      // Gone: moved with the session, perhaps.
      this.relocate = true;
      return;
    }
    if (size < this.offset) {
      // Rewritten (rare): start over.
      this.offset = 0;
      this.anchor = Buffer.alloc(0);
      this.hasIncomplete = false;
    }
    if (size === this.offset) {
      this.idle();
      return;
    }
    this.idlePolls = 0;
    const bytes = readBytes(path, this.offset, size);
    const end = bytes.lastIndexOf(0x0a);
    if (end < 0) {
      this.hasIncomplete = bytes.length > 0;
      return;
    }
    // Keep offset aligned to complete newline boundaries so a chunk boundary inside a CJK/emoji
    // UTF-8 sequence is re-read whole once the line finishes instead of decoding into U+FFFD.
    this.offset += end + 1;
    this.anchor = Buffer.from(bytes.subarray(Math.max(0, end + 1 - ANCHOR_BYTES), end + 1));
    this.hasIncomplete = end + 1 < bytes.length;
    const skip = this.skip;
    this.skip = undefined;
    for (const line of bytes.subarray(0, end).toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      // Claude's own word that the session's folder changed: look for its copy there without waiting.
      if (line.includes('"type":"relocated"')) this.relocate = true;
      if (!skip?.(line)) this.options.onLine(line);
    }
  }

  private idle(): void {
    // Not growing: the session may be going on in a copy somewhere else.
    if (++this.idlePolls % RELOCATE_AFTER_IDLE_POLLS === 0) this.relocate = true;
  }

  private resolve(): string | undefined {
    if (!this.path) {
      this.path = this.options.locate();
      return this.path;
    }
    if (!this.relocate) return this.path;
    this.relocate = false;
    const next = this.options.locate();
    if (next && next !== this.path) this.follow(next);
    return this.path;
  }

  /**
   * Goes on in `next`, the session's transcript after a move. A moved or
   * copied transcript begins with the same bytes, so reading continues where
   * it was; when it doesn't, it is read from its start, and whoever takes the
   * lines tells the ones already read by their ids.
   */
  private follow(next: string): void {
    let size: number;
    try {
      size = statSync(next).size;
    } catch {
      return;
    }
    let anchor = this.anchor;
    if (anchor.length === 0 && this.offset > 0) {
      try {
        anchor = readBytes(this.path!, Math.max(0, this.offset - ANCHOR_BYTES), this.offset);
      } catch {
        // The old file is gone (renamed into place): nothing to compare, and its bytes are the same.
      }
    }
    let same = size >= this.offset;
    if (same && anchor.length > 0) {
      try {
        same = readBytes(next, this.offset - anchor.length, this.offset).equals(anchor);
      } catch {
        return;
      }
    }
    this.path = next;
    this.idlePolls = 0;
    if (!same) {
      this.offset = 0;
      this.anchor = Buffer.alloc(0);
      this.hasIncomplete = false;
      // (While paused, what the file already holds can't be told from what was written meanwhile.)
      this.looked = size;
    }
    this.options.onMoved?.(next);
  }
}
