import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  MethodResult,
  SubagentInfo,
  SwarmMember,
  SwarmMemberState,
  SwarmPlan,
  SwarmPost,
  SwarmScreenshot,
  SwarmSnapshot,
  SwarmThread,
} from "@linkshell/wire";

export const MAX_SWARM_POST_CHARS = 2400;
export const MAX_SWARM_SCREENSHOT_BYTES = 4 * 1024 * 1024;
const MAX_BOARD_FILE_BYTES = 32 * 1024 * 1024;

const SCREENSHOT_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

const WORKSPACE_MODES = new Set(["inherit", "share", "branch"]);
const KNOWN_TAGS = ["done", "stall", "quota", "blocked"] as const;
const STATE_SORT_RANK: Record<SwarmMemberState, number> = {
  working: 0,
  waiting: 1,
  stopped: 2,
  killed: 3,
};

export interface ReadAntigravitySwarmOptions {
  afterSeq?: number;
  postSeq?: number;
  screenshotPath?: string;
  subagents?: readonly SubagentInfo[];
  activeToolByNativeId?: ReadonlyMap<string, string>;
}

function str(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function isSafePathSegment(segment: string): boolean {
  if (!segment || segment === "." || segment === "..") return false;
  if (segment.includes("/") || segment.includes("\\") || segment.includes("\0")) return false;
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return isRecord(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/** Strips fenced code blocks and inline code spans so CSS at-rules and examples do not pollute board metadata. */
function stripCodeForMetadata(text: string): string {
  return text
    .replace(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2[ \t]*(?=\n|$)/g, "$1 ")
    .replace(/`[^`\n]+`/g, " ");
}

function extractLeadingMentions(text: string): Set<string> {
  const result = new Set<string>();
  const trimmed = text.trimStart();
  const match = /^((?:@[a-z0-9][a-z0-9_-]*(?:[\s,]+|$))+)/.exec(trimmed);
  if (!match) return result;
  for (const token of match[1]!.matchAll(/@([a-z0-9][a-z0-9_-]*)/g)) {
    result.add(token[1]!);
  }
  return result;
}

function extractMentions(text: string, agent: string): string[] {
  const stripped = stripCodeForMetadata(text);
  const leading = extractLeadingMentions(text);
  const seen = new Set<string>();
  const mentions: string[] = [];
  const re = /(?<![A-Za-z0-9._%+-])@([a-z0-9][a-z0-9_-]*)(?![a-z0-9_/-])/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stripped)) !== null) {
    const token = match[1]!;
    if (token === agent && !leading.has(agent)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    mentions.push(token);
  }
  return mentions;
}

function extractTags(text: string): string[] {
  const stripped = stripCodeForMetadata(text);
  const tags: string[] = [];
  for (const tag of KNOWN_TAGS) {
    if (new RegExp(`\\[${tag}\\]`, "i").test(stripped)) {
      tags.push(tag);
    }
  }
  return tags;
}

function extractScreenshots(text: string, seq: number, agent: string, time?: string): SwarmScreenshot[] {
  const screenshots: SwarmScreenshot[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^Screenshot:\s*(.+?)\s*\|\s*(.+)$/.exec(line.trim());
    if (!match) continue;
    const path = match[1]!.trim();
    const caption = match[2]!.trim();
    if (!path || !caption) continue;
    screenshots.push({
      seq,
      agent,
      path,
      caption,
      ...(time ? { time } : {}),
    });
  }
  return screenshots;
}

function parsePlan(raw: Record<string, unknown> | undefined): SwarmPlan | undefined {
  if (!raw) return undefined;
  let goal: SwarmPlan["goal"];
  if (isRecord(raw.goal)) {
    const title = str(raw.goal.title);
    if (title) {
      const line = str(raw.goal.line);
      goal = { title, ...(line ? { line } : {}) };
    }
  }

  let tasks: Record<string, string> | undefined;
  if (isRecord(raw.tasks)) {
    const entries: Record<string, string> = {};
    let count = 0;
    for (const [key, value] of Object.entries(raw.tasks)) {
      const taskText = str(value);
      if (key.trim() && taskText) {
        entries[key] = taskText;
        count += 1;
      }
    }
    if (count > 0) tasks = entries;
  }

  let threads: SwarmThread[] | undefined;
  if (Array.isArray(raw.threads)) {
    const parsedThreads: SwarmThread[] = [];
    for (const item of raw.threads) {
      if (!isRecord(item)) continue;
      const id = str(item.id);
      const title = str(item.title);
      if (!id || !title) continue;
      const threadGoal = str(item.goal);
      const threadTasks = Array.isArray(item.tasks)
        ? item.tasks.map((entry) => str(entry)).filter((entry): entry is string => Boolean(entry))
        : [];
      parsedThreads.push({
        id,
        title,
        ...(threadGoal ? { goal: threadGoal } : {}),
        tasks: threadTasks,
      });
    }
    if (parsedThreads.length > 0) threads = parsedThreads;
  }

  if (!goal && !tasks && !threads) return undefined;
  return {
    ...(goal ? { goal } : {}),
    ...(tasks ? { tasks } : {}),
    ...(threads ? { threads } : {}),
  };
}

interface ParsedBoard {
  posts: SwarmPost[];
  head: number;
  lastPostSeqByAgent: Map<string, number>;
  allowedScreenshotPaths: Set<string>;
}

function readBoard(boardPath: string): ParsedBoard {
  const empty: ParsedBoard = {
    posts: [],
    head: 0,
    lastPostSeqByAgent: new Map(),
    allowedScreenshotPaths: new Set(),
  };
  if (!isFile(boardPath)) return empty;
  let content: string;
  try {
    const st = statSync(boardPath);
    if (st.size > MAX_BOARD_FILE_BYTES) return empty;
    content = readFileSync(boardPath, "utf8");
  } catch {
    return empty;
  }

  const bySeq = new Map<number, SwarmPost>();
  let head = 0;
  const lastPostSeqByAgent = new Map<string, number>();
  const allowedScreenshotPaths = new Set<string>();

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const seq = parsed.seq;
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq <= 0) continue;
    const agent = str(parsed.agent);
    if (!agent) continue;
    const text = typeof parsed.text === "string" ? parsed.text : "";
    const time = str(parsed.time);
    const kind = str(parsed.kind);

    const mentions = extractMentions(text, agent);
    const tags = extractTags(text);
    const screenshots = extractScreenshots(text, seq, agent, time);
    for (const shot of screenshots) allowedScreenshotPaths.add(shot.path);

    const post: SwarmPost = {
      seq,
      agent,
      text,
      ...(time ? { time } : {}),
      ...(kind ? { kind } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      ...(screenshots.length > 0 ? { screenshots } : {}),
    };
    bySeq.set(seq, post);
    if (seq > head) head = seq;
    const prev = lastPostSeqByAgent.get(agent) ?? 0;
    if (seq > prev) lastPostSeqByAgent.set(agent, seq);
  }

  const posts = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return { posts, head, lastPostSeqByAgent, allowedScreenshotPaths };
}

function truncatePost(post: SwarmPost): SwarmPost {
  if (post.text.length <= MAX_SWARM_POST_CHARS) return post;
  return {
    ...post,
    text: post.text.slice(0, MAX_SWARM_POST_CHARS),
    truncated: true,
  };
}

function matchSubagent(
  name: string,
  role: "coordinator" | "worker",
  conversationId: string | undefined,
  subagents: readonly SubagentInfo[] | undefined,
): SubagentInfo | undefined {
  if (role === "coordinator" || !subagents || subagents.length === 0) return undefined;
  if (conversationId) {
    const byId = subagents.find((sub) => sub.nativeSessionId === conversationId);
    if (byId) return byId;
  }
  return subagents.find((sub) => sub.name === name);
}

function resolveMemberState(
  raw: Record<string, unknown>,
  role: "coordinator" | "worker",
  subagent: SubagentInfo | undefined,
): { state: SwarmMemberState; killed: boolean } {
  const phase = str(raw.phase)?.toUpperCase();
  const desiredState = str(raw.desired_state)?.toUpperCase();
  const wakeMode = str(raw.wake_mode)?.toLowerCase();

  const isKilled = raw.killed === true || phase === "KILLED" || desiredState === "KILLED";
  if (isKilled) return { state: "killed", killed: true };
  if (phase === "STOPPED" || desiredState === "STOPPED") return { state: "stopped", killed: false };
  if (subagent?.running === true) return { state: "working", killed: false };
  if (wakeMode === "working") {
    if (role === "worker" && subagent?.running === false) return { state: "waiting", killed: false };
    return { state: "working", killed: false };
  }
  return { state: "waiting", killed: false };
}

function parseMembers(
  rawMembersJson: Record<string, unknown> | undefined,
  plan: SwarmPlan | undefined,
  lastPostSeqByAgent: ReadonlyMap<string, number>,
  opts?: ReadAntigravitySwarmOptions,
): SwarmMember[] {
  const membersMap = rawMembersJson && isRecord(rawMembersJson.members) ? rawMembersJson.members : undefined;
  if (!membersMap) return [];

  const members: SwarmMember[] = [];
  for (const [name, entry] of Object.entries(membersMap)) {
    if (!name.trim() || !isRecord(entry)) continue;
    const rawRole = str(entry.role)?.toLowerCase();
    const role: "coordinator" | "worker" =
      rawRole === "coordinator" ? "coordinator" : rawRole === "worker" ? "worker" : name === "coordinator" ? "coordinator" : "worker";
    const conversationId = str(entry.conversation_id);
    const subagent = matchSubagent(name, role, conversationId, opts?.subagents);
    const { state, killed } = resolveMemberState(entry, role, subagent);
    const model = str(entry.model) ?? str(entry.applied_model) ?? str(entry.desired_model);
    const rawWorkspaceMode = str(entry.workspace_mode)?.toLowerCase();
    const workspaceMode =
      rawWorkspaceMode && WORKSPACE_MODES.has(rawWorkspaceMode)
        ? (rawWorkspaceMode as "inherit" | "share" | "branch")
        : undefined;
    const workspace = str(entry.workspace);
    const lastReadSeq = nonNegInt(entry.last_read_seq);
    const lastPostSeq = lastPostSeqByAgent.get(name);
    const task = plan?.tasks?.[name];
    const currentActivity =
      state === "working" && conversationId ? str(opts?.activeToolByNativeId?.get(conversationId)) : undefined;

    members.push({
      name,
      role,
      state,
      ...(model ? { model } : {}),
      ...(workspaceMode ? { workspaceMode } : {}),
      ...(workspace ? { workspace } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(subagent?.toolCallId ? { toolCallId: subagent.toolCallId } : {}),
      ...(task ? { task } : {}),
      ...(currentActivity ? { currentActivity } : {}),
      ...(lastReadSeq !== undefined ? { lastReadSeq } : {}),
      ...(lastPostSeq !== undefined ? { lastPostSeq } : {}),
      killed,
    });
  }

  members.sort((a, b) => {
    if (a.role !== b.role) return a.role === "coordinator" ? -1 : 1;
    const rankDiff = STATE_SORT_RANK[a.state] - STATE_SORT_RANK[b.state];
    if (rankDiff !== 0) return rankDiff;
    return a.name.localeCompare(b.name);
  });

  return members;
}

function computeLive(members: readonly SwarmMember[], allPosts: readonly SwarmPost[]): boolean {
  const workers = members.filter((member) => member.role === "worker");
  if (workers.some((member) => member.state === "working")) return true;

  let latestCoordinatorPost: SwarmPost | undefined;
  for (let i = allPosts.length - 1; i >= 0; i--) {
    if (allPosts[i]!.agent === "coordinator") {
      latestCoordinatorPost = allPosts[i];
      break;
    }
  }
  const coordinatorClosed = Boolean(
    latestCoordinatorPost &&
      /^\s*\[done\]/i.test(latestCoordinatorPost.text) &&
      (!latestCoordinatorPost.mentions || latestCoordinatorPost.mentions.length === 0) &&
      !allPosts.some((post) => post.seq > latestCoordinatorPost.seq && post.agent !== "monitor"),
  );
  if (coordinatorClosed) return false;

  if (workers.some((member) => member.state === "working" || member.state === "waiting")) return true;
  return members.some((member) => member.state === "working");
}

function isStrictlyInside(targetPath: string, rootDir: string): boolean {
  const rel = relative(rootDir, targetPath);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  return true;
}

function loadScopedScreenshot(
  brainRoot: string,
  nativeId: string,
  members: readonly SwarmMember[],
  allowedPaths: ReadonlySet<string>,
  requestedPath: string | undefined,
): { mimeType: string; dataUrl: string } | undefined {
  if (!requestedPath || requestedPath.includes("\0")) return undefined;
  const trimmed = requestedPath.trim();
  if (!trimmed || !allowedPaths.has(trimmed)) return undefined;

  const requestedExt = extname(trimmed).toLowerCase();
  if (!(requestedExt in SCREENSHOT_MIME_BY_EXT)) return undefined;

  let realTarget: string;
  try {
    realTarget = realpathSync(resolve(trimmed));
  } catch {
    return undefined;
  }

  const realExt = extname(realTarget).toLowerCase();
  const mimeType = SCREENSHOT_MIME_BY_EXT[realExt];
  if (!mimeType) return undefined;

  const allowedConversationIds = new Set<string>();
  if (isSafePathSegment(nativeId)) allowedConversationIds.add(nativeId);
  for (const member of members) {
    if (member.conversationId && isSafePathSegment(member.conversationId)) {
      allowedConversationIds.add(member.conversationId);
    }
  }

  let withinAllowedRoot = false;
  for (const id of allowedConversationIds) {
    const candidateRoot = join(brainRoot, id);
    if (!existsSync(candidateRoot)) continue;
    try {
      const realRoot = realpathSync(candidateRoot);
      if (isStrictlyInside(realTarget, realRoot)) {
        withinAllowedRoot = true;
        break;
      }
    } catch {
      continue;
    }
  }
  if (!withinAllowedRoot) return undefined;

  try {
    const st = statSync(realTarget);
    if (!st.isFile() || st.size > MAX_SWARM_SCREENSHOT_BYTES) return undefined;
    const bytes = readFileSync(realTarget);
    if (bytes.length > MAX_SWARM_SCREENSHOT_BYTES) return undefined;
    return {
      mimeType,
      dataUrl: `data:${mimeType};base64,${bytes.toString("base64")}`,
    };
  } catch {
    return undefined;
  }
}

/**
 * Reads an Antigravity Swarm Board from `<dataDir>/brain/<nativeId>/.system_generated/swarm/`.
 * Returns `{ swarm: null }` when the directory or both `members.json` and `board.jsonl` are absent.
 */
export function readAntigravitySwarm(
  dataDir: string,
  nativeId: string,
  opts?: ReadAntigravitySwarmOptions,
): MethodResult<"sessions.swarm"> {
  if (!dataDir || !isSafePathSegment(nativeId)) return { swarm: null };

  const brainRoot = join(dataDir, "brain");
  const swarmDir = join(brainRoot, nativeId, ".system_generated", "swarm");
  if (!isDirectory(swarmDir)) return { swarm: null };

  const membersPath = join(swarmDir, "members.json");
  const boardPath = join(swarmDir, "board.jsonl");
  if (!isFile(membersPath) && !isFile(boardPath)) return { swarm: null };

  const swarmJson = readJsonObject(join(swarmDir, "swarm.json"));
  const planJson = readJsonObject(join(swarmDir, "plan.json"));
  const membersJson = readJsonObject(membersPath);
  const board = readBoard(boardPath);

  const plan = parsePlan(planJson);
  const members = parseMembers(membersJson, plan, board.lastPostSeqByAgent, opts);
  const live = computeLive(members, board.posts);

  const sinceSeq =
    typeof opts?.afterSeq === "number" && Number.isInteger(opts.afterSeq) && opts.afterSeq > 0 ? opts.afterSeq : 0;
  const posts = board.posts.filter((post) => post.seq > sinceSeq).map(truncatePost);

  const swarmId = str(swarmJson?.swarm_id) ?? nativeId;
  const title = str(membersJson?.title) ?? str(swarmJson?.title);
  const createdAt = str(swarmJson?.created_at);

  const swarm: SwarmSnapshot = {
    swarmId,
    ...(title ? { title } : {}),
    ...(createdAt ? { createdAt } : {}),
    live,
    head: board.head,
    sinceSeq,
    ...(plan ? { plan } : {}),
    members,
    posts,
  };

  const post =
    typeof opts?.postSeq === "number" && Number.isInteger(opts.postSeq) && opts.postSeq > 0
      ? board.posts.find((entry) => entry.seq === opts.postSeq)
      : undefined;

  const screenshot = loadScopedScreenshot(
    brainRoot,
    nativeId,
    members,
    board.allowedScreenshotPaths,
    opts?.screenshotPath,
  );

  return {
    swarm,
    ...(post ? { post } : {}),
    ...(screenshot ? { screenshot } : {}),
  };
}
