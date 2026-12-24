import type {
  SwarmMember,
  SwarmMemberState,
  SwarmPost,
  SwarmScreenshot,
  SwarmSnapshot,
} from "@linkshell/wire";
import { errorCode, isFeatureUnsupportedError } from "./action-error";

const RPC_METHOD_NOT_FOUND = -32601;

/**
 * High `afterSeq` sentinel passed by `useSwarmProbe` so the host returns full swarm
 * metadata (`title`, `live`, `head`, `members`, `plan`) with `posts: []` — avoiding
 * full-board bandwidth amplification for the compact live banner.
 */
export const SWARM_PROBE_AFTER_SEQ = 2_147_483_647;

/**
 * Returns true ONLY when an older host does not implement `sessions.swarm`
 * (`-32601`, `method_not_found`, `host_outdated`, or `not_supported`).
 * Genuine `not_found` errors (e.g. missing session) MUST NOT be misclassified here.
 */
export function isSwarmUnsupportedError(error: unknown): boolean {
  if (isFeatureUnsupportedError(error)) return true;

  const appCode = errorCode(error);
  if (appCode === "not_found") return false;
  if (appCode === "host_outdated" || appCode === "not_supported" || appCode === "method_not_found") {
    return true;
  }
  if (appCode) return false;

  if (error && typeof error === "object") {
    const rec = error as { code?: unknown; appCode?: unknown };
    if (rec.code === "not_found" || rec.appCode === "not_found") return false;
    if (
      rec.code === RPC_METHOD_NOT_FOUND ||
      rec.code === "method_not_found" ||
      rec.code === "host_outdated" ||
      rec.code === "not_supported" ||
      rec.appCode === "method_not_found" ||
      rec.appCode === "host_outdated" ||
      rec.appCode === "not_supported"
    ) {
      return true;
    }
    if (
      (typeof rec.code === "string" && rec.code.length > 0) ||
      (typeof rec.appCode === "string" && rec.appCode.length > 0)
    ) {
      return false;
    }
  }

  const message =
    error instanceof Error
      ? error.message
      : error && typeof error === "object" && "message" in error
        ? String((error as { message?: unknown }).message ?? "")
        : String(error ?? "");
  return /method not found|unknown method|-32601|host_outdated|not_supported/i.test(message);
}

/**
 * Merges an initial or incremental (`afterSeq`) swarm snapshot into the previous state,
 * deduplicating posts by `seq` and preserving any untruncated full posts already fetched via `postSeq`.
 */
export function mergeSwarmSnapshot(
  prev: SwarmSnapshot | null,
  incoming: SwarmSnapshot | null,
  expandedPosts?: ReadonlyMap<number, SwarmPost>,
): SwarmSnapshot | null {
  if (!incoming) return null;

  const sameSwarm = prev !== null && prev.swarmId === incoming.swarmId;
  const incremental = sameSwarm && incoming.sinceSeq > 0;
  const bySeq = new Map<number, SwarmPost>();

  if (incremental && prev) {
    for (const post of prev.posts) {
      bySeq.set(post.seq, post);
    }
  }

  for (const post of incoming.posts) {
    const existing = bySeq.get(post.seq);
    const expanded = expandedPosts?.get(post.seq);
    if (expanded && !expanded.truncated) {
      bySeq.set(post.seq, { ...post, text: expanded.text, truncated: false });
    } else if (existing && !existing.truncated && post.truncated) {
      bySeq.set(post.seq, { ...post, text: existing.text, truncated: false });
    } else {
      bySeq.set(post.seq, post);
    }
  }

  if (sameSwarm && expandedPosts) {
    for (const [seq, expanded] of expandedPosts) {
      const current = bySeq.get(seq);
      if (current && current.truncated && !expanded.truncated) {
        bySeq.set(seq, { ...current, text: expanded.text, truncated: false });
      }
    }
  }

  const posts = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return {
    ...incoming,
    head: Math.max(incoming.head, posts.length > 0 ? posts[posts.length - 1]!.seq : 0),
    sinceSeq: incremental && prev ? prev.sinceSeq : incoming.sinceSeq,
    posts,
  };
}

export function extractSwarmScreenshots(posts: readonly SwarmPost[]): SwarmScreenshot[] {
  const seen = new Set<string>();
  const out: SwarmScreenshot[] = [];
  for (const post of posts) {
    for (const shot of post.screenshots ?? []) {
      const key = `${shot.seq}:${shot.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(shot);
    }
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/* ============================================================================
 * Code-Aware Post Scanning (@mentions, [tags], #seq)
 * ============================================================================ */

const FENCED_CODE_RE = /(^|\n)(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?)?\n\2[ \t]*(?=\n|$)/g;
const INLINE_CODE_RE = /`[^`\n]+`/g;
const CODE_SPAN_RE = /(?:^|\n)(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?)?\n\1[ \t]*(?=\n|$)|`[^`\n]+`/g;
const TOKEN_RE = /(@[a-zA-Z0-9][a-zA-Z0-9_-]*|\[[a-zA-Z0-9_-]{2,20}\]|#\d+\b)/g;

/** Strips fenced code blocks and inline code spans before metadata scanning. */
export function stripCodeSpans(text: string): string {
  return text.replace(FENCED_CODE_RE, "$1 ").replace(INLINE_CODE_RE, " ");
}

export type PostSegment =
  | { kind: "text"; text: string }
  | { kind: "mention"; text: string; target: string }
  | { kind: "tag"; text: string; tag: string; tone: "ok" | "waiting" | "danger" | "neutral" }
  | { kind: "seq"; text: string; seq: number };

export function tagToneOf(tag: string): "ok" | "waiting" | "danger" | "neutral" {
  const lower = tag.toLowerCase();
  if (lower === "done" || lower === "ok" || lower === "pass" || lower === "passed" || lower === "merged" || lower === "fixed") {
    return "ok";
  }
  if (lower === "stall" || lower === "stalled" || lower === "blocked" || lower === "wait" || lower === "waiting" || lower === "warn" || lower === "question") {
    return "waiting";
  }
  if (lower === "error" || lower === "fail" || lower === "failed" || lower === "crash") {
    return "danger";
  }
  return "neutral";
}

function pushTextSegment(out: PostSegment[], text: string) {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === "text") {
    last.text += text;
  } else {
    out.push({ kind: "text", text });
  }
}

function tokenizeNonCodeChunk(chunk: string, out: PostSegment[]) {
  if (!chunk) return;
  let lastIndex = 0;
  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = TOKEN_RE.exec(chunk)) !== null) {
    const start = match.index;
    const token = match[0];

    if (token.startsWith("@")) {
      // Avoid email addresses (a@b.com) and scoped package names (@scope/pkg).
      if (start > 0 && /[A-Za-z0-9._%+-]/.test(chunk[start - 1]!)) continue;
      if (chunk[start + token.length] === "/") continue;
    } else if (token.startsWith("#")) {
      // Avoid identifiers, HTML entities, and URL fragments (foo#123, &#12;, url/#1).
      if (start > 0 && /[A-Za-z0-9_&#/]/.test(chunk[start - 1]!)) continue;
    }

    if (start > lastIndex) {
      pushTextSegment(out, chunk.slice(lastIndex, start));
    }

    if (token.startsWith("@")) {
      out.push({ kind: "mention", text: token, target: token.slice(1) });
    } else if (token.startsWith("[")) {
      const inner = token.slice(1, -1);
      out.push({ kind: "tag", text: token, tag: inner, tone: tagToneOf(inner) });
    } else {
      const seq = Number.parseInt(token.slice(1), 10);
      if (Number.isFinite(seq) && seq > 0 && seq <= 99_999) {
        out.push({ kind: "seq", text: token, seq });
      } else {
        pushTextSegment(out, token);
      }
    }
    lastIndex = start + token.length;
  }

  if (lastIndex < chunk.length) {
    pushTextSegment(out, chunk.slice(lastIndex));
  }
}

/**
 * Tokenizes a swarm board post into plain text, `@mention`s, `[tag]` pills, and `#seq` jump refs.
 * Fenced code blocks and inline code spans are preserved verbatim as plain text so code examples
 * never produce false mentions, tags, or `#seq` links.
 */
export function parseSwarmPostSegments(text: string): PostSegment[] {
  if (!text) return [];
  const out: PostSegment[] = [];
  let lastIndex = 0;
  CODE_SPAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = CODE_SPAN_RE.exec(text)) !== null) {
    const start = match.index;
    const codeText = match[0];
    if (start > lastIndex) {
      tokenizeNonCodeChunk(text.slice(lastIndex, start), out);
    }
    pushTextSegment(out, codeText);
    lastIndex = start + codeText.length;
  }

  if (lastIndex < text.length) {
    tokenizeNonCodeChunk(text.slice(lastIndex), out);
  }
  return out;
}

/** Extracts normalized mention targets from a post (`post.mentions` plus non-code inline `@name` tokens). */
export function postMentionTargets(post: SwarmPost): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string) => {
    const name = raw.replace(/^@/, "").trim();
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push(name);
  };
  for (const mention of post.mentions ?? []) push(mention);
  for (const seg of parseSwarmPostSegments(post.text)) {
    if (seg.kind === "mention") push(seg.target);
  }
  return out;
}

function hasDoneTag(post: SwarmPost): boolean {
  if (post.tags?.some((tag) => tag.toLowerCase() === "done")) return true;
  return /\[done\]/i.test(stripCodeSpans(post.text));
}

/* ============================================================================
 * Member Grouping & Authentic Antigravity Thread / Snapshot-at-Seq Derivation
 * ============================================================================ */

export interface GroupedSwarmMembers {
  coordinators: SwarmMember[];
  active: SwarmMember[];
  standingBy: SwarmMember[];
  retired: SwarmMember[];
}

export function isSwarmMemberRetired(member: Pick<SwarmMember, "killed" | "state">): boolean {
  return Boolean(member.killed || member.state === "killed" || member.state === "stopped");
}

export function groupSwarmMembers(members: readonly SwarmMember[]): GroupedSwarmMembers {
  const coordinators: SwarmMember[] = [];
  const active: SwarmMember[] = [];
  const standingBy: SwarmMember[] = [];
  const retired: SwarmMember[] = [];

  for (const member of members) {
    if (member.role === "coordinator") {
      coordinators.push(member);
    } else if (isSwarmMemberRetired(member)) {
      retired.push(member);
    } else if (member.state === "working") {
      active.push(member);
    } else {
      standingBy.push(member);
    }
  }

  return { coordinators, active, standingBy, retired };
}

export function latestMemberPost(posts: readonly SwarmPost[], member: Pick<SwarmMember, "name" | "lastPostSeq">): SwarmPost | undefined {
  if (member.lastPostSeq !== undefined) {
    const exact = posts.find((post) => post.seq === member.lastPostSeq);
    if (exact) return exact;
  }
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    if (posts[i]!.agent === member.name) return posts[i]!;
  }
  return undefined;
}

export interface SwarmThreadGroup {
  id: string;
  title: string;
  goal?: string;
  isOther?: boolean;
  memberNames: string[];
}

export interface SwarmMemberAtSeq {
  name: string;
  role: "coordinator" | "worker";
  appeared: boolean;
  done: boolean;
  retired: boolean;
  active: boolean;
  state: SwarmMemberState;
  postCount: number;
  lastPostSeq?: number;
  toolCallId?: string;
  task?: string;
  currentActivity?: string;
  model?: string;
}

export interface SwarmThreadAtSeq {
  id: string;
  title: string;
  goal?: string;
  isOther?: boolean;
  members: SwarmMemberAtSeq[];
  doneCount: number;
  totalCount: number;
  activeCount: number;
  ratio: number;
  status: "complete" | "active" | "pending";
}

export interface SwarmMentionEdge {
  from: string;
  to: string;
  directCount: number;
  viaAllCount: number;
  totalCount: number;
  directActiveAtSeq: boolean;
  viaAllActiveAtSeq: boolean;
}

export interface DerivedSwarmAtSeq {
  seq: number;
  head: number;
  title: string;
  live: boolean;
  visiblePosts: SwarmPost[];
  currentPost?: SwarmPost;
  speaker?: string;
  currentMentions: ReadonlySet<string>;
  members: SwarmMemberAtSeq[];
  memberByName: Map<string, SwarmMemberAtSeq>;
  coordinator?: SwarmMemberAtSeq;
  threads: SwarmThreadAtSeq[];
  totalWorkers: number;
  doneWorkers: number;
  edges: SwarmMentionEdge[];
  allMentionCount: number;
}

/**
 * Groups non-coordinator workers into `plan.threads` (where `thread.tasks` are worker roster names)
 * plus an automatic `"Other"` thread whenever unassigned workers exist outside `plan.threads`.
 */
export function buildSwarmThreadGroups(
  swarm: SwarmSnapshot,
  otherTitle = "Other",
): SwarmThreadGroup[] {
  const coordinatorNames = new Set<string>(["coordinator"]);
  for (const member of swarm.members) {
    if (member.role === "coordinator") coordinatorNames.add(member.name);
  }
  const knownWorkers = swarm.members.filter((m) => m.role !== "coordinator");
  const assigned = new Set<string>();
  const groups: SwarmThreadGroup[] = [];

  for (const thread of swarm.plan?.threads ?? []) {
    const memberNames: string[] = [];
    for (const rawName of thread.tasks) {
      const name = rawName.trim();
      if (!name || coordinatorNames.has(name) || assigned.has(name)) continue;
      assigned.add(name);
      memberNames.push(name);
    }
    groups.push({
      id: thread.id,
      title: thread.title,
      ...(thread.goal ? { goal: thread.goal } : {}),
      memberNames,
    });
  }

  const unassigned: string[] = [];
  for (const worker of knownWorkers) {
    if (!assigned.has(worker.name)) {
      assigned.add(worker.name);
      unassigned.push(worker.name);
    }
  }
  if (unassigned.length > 0) {
    groups.push({
      id: "__other__",
      title: otherTitle,
      isOther: true,
      memberNames: unassigned,
    });
  }

  return groups;
}

/**
 * Pure Snapshot-at-Seq derivation matching Desktop's `deriveSwarmAtSeq`:
 * - Maps `plan.tasks` (`Record<memberName, taskDescription>`) and `thread.tasks` (`memberName[]`)
 * - Derives member `done` / `retired` / `active` state from `snapshot.members`, board `[done]` posts, and `killed` state
 * - Computes thread completion counts and automatic `"Other"` grouping
 * - Computes separate direct and `viaAll` mention edges
 */
export function deriveSwarmAtSeq(
  swarm: SwarmSnapshot,
  requestedSeq?: number,
  otherTitle = "Other",
): DerivedSwarmAtSeq {
  const head = Math.max(
    swarm.head,
    swarm.posts.length > 0 ? swarm.posts[swarm.posts.length - 1]!.seq : 0,
  );
  const targetSeq = requestedSeq === undefined ? head : requestedSeq;
  const seq = head === 0 ? 0 : Math.max(1, Math.min(head, Math.round(targetSeq)));
  const atHead = seq >= head;
  const visiblePosts = swarm.posts.filter((post) => post.seq <= seq);
  const currentPost = visiblePosts.length > 0 ? visiblePosts[visiblePosts.length - 1] : undefined;

  const baseByName = new Map<string, SwarmMember>();
  for (const member of swarm.members) {
    baseByName.set(member.name, member);
  }

  const appearedSet = new Set<string>();
  const postCountByAgent = new Map<string, number>();
  const lastPostSeqByAgent = new Map<string, number>();
  const lastDoneSeqByAgent = new Map<string, number>();
  const lastBriefToAgent = new Map<string, number>();

  const directCounts = new Map<string, number>();
  const directActiveKeys = new Set<string>();
  const allSenders: Array<{ agent: string; seq: number; isCurrent: boolean }> = [];
  let allMentionCount = 0;

  for (const member of swarm.members) {
    if (member.role === "coordinator") {
      appearedSet.add(member.name);
    }
  }

  for (const post of visiblePosts) {
    appearedSet.add(post.agent);
    postCountByAgent.set(post.agent, (postCountByAgent.get(post.agent) ?? 0) + 1);
    lastPostSeqByAgent.set(post.agent, post.seq);

    if (hasDoneTag(post)) {
      lastDoneSeqByAgent.set(post.agent, post.seq);
    }

    const isCurrent = currentPost !== undefined && post.seq === currentPost.seq;
    const mentions = postMentionTargets(post);
    let hasAll = false;
    for (const target of mentions) {
      if (target.toLowerCase() === "all") {
        hasAll = true;
        continue;
      }
      appearedSet.add(target);
      if (post.kind === "brief") {
        lastBriefToAgent.set(target, post.seq);
      }
      if (target !== post.agent) {
        const edgeKey = `${post.agent}\0${target}`;
        directCounts.set(edgeKey, (directCounts.get(edgeKey) ?? 0) + 1);
        if (isCurrent) directActiveKeys.add(edgeKey);
      }
    }

    if (hasAll) {
      allMentionCount += 1;
      allSenders.push({ agent: post.agent, seq: post.seq, isCurrent });
    }
  }

  const allNames = new Set<string>(baseByName.keys());
  for (const name of appearedSet) allNames.add(name);
  for (const thread of swarm.plan?.threads ?? []) {
    for (const rawName of thread.tasks) {
      const name = rawName.trim();
      if (name) allNames.add(name);
    }
  }

  const members: SwarmMemberAtSeq[] = [];
  const memberByName = new Map<string, SwarmMemberAtSeq>();

  for (const name of allNames) {
    const base = baseByName.get(name);
    const role: "coordinator" | "worker" =
      base?.role ?? (name === "coordinator" ? "coordinator" : "worker");
    const appeared = atHead ? true : appearedSet.has(name);
    const postCount = postCountByAgent.get(name) ?? 0;
    const lastPostSeq = lastPostSeqByAgent.get(name);
    const lastDoneSeq = lastDoneSeqByAgent.get(name) ?? 0;
    const lastBriefSeq = lastBriefToAgent.get(name) ?? 0;

    const retired = atHead ? Boolean(base?.killed || base?.state === "killed") : false;
    const doneByPost = lastDoneSeq > 0 && lastDoneSeq >= lastBriefSeq;
    const done = role === "worker" ? doneByPost || (atHead && retired) : doneByPost;

    let state: SwarmMemberState;
    if (atHead && base) {
      state = base.state;
    } else if (!appeared) {
      state = "stopped";
    } else if (done) {
      state = "waiting";
    } else {
      state = "working";
    }

    const active = atHead ? state === "working" : appeared && !done;
    const task = base?.task ?? swarm.plan?.tasks?.[name];

    const entry: SwarmMemberAtSeq = {
      name,
      role,
      appeared,
      done,
      retired,
      active,
      state,
      postCount,
      ...(lastPostSeq !== undefined ? { lastPostSeq } : {}),
      ...(base?.toolCallId ? { toolCallId: base.toolCallId } : {}),
      ...(task ? { task } : {}),
      ...(atHead && base?.currentActivity ? { currentActivity: base.currentActivity } : {}),
      ...(base?.model ? { model: base.model } : {}),
    };
    members.push(entry);
    memberByName.set(name, entry);
  }

  members.sort((a, b) => {
    if (a.role !== b.role) return a.role === "coordinator" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  // Expand @all broadcasts separately from direct mentions.
  const viaAllCounts = new Map<string, number>();
  const viaAllActiveKeys = new Set<string>();
  for (const broadcast of allSenders) {
    for (const member of members) {
      if (!member.appeared || member.name === broadcast.agent) continue;
      const edgeKey = `${broadcast.agent}\0${member.name}`;
      viaAllCounts.set(edgeKey, (viaAllCounts.get(edgeKey) ?? 0) + 1);
      if (broadcast.isCurrent) viaAllActiveKeys.add(edgeKey);
    }
  }

  const edgeKeys = new Set<string>([...directCounts.keys(), ...viaAllCounts.keys()]);
  const edges: SwarmMentionEdge[] = [];
  for (const edgeKey of edgeKeys) {
    const [from, to] = edgeKey.split("\0") as [string, string];
    const directCount = directCounts.get(edgeKey) ?? 0;
    const viaAllCount = viaAllCounts.get(edgeKey) ?? 0;
    if (directCount === 0 && viaAllCount === 0) continue;
    edges.push({
      from,
      to,
      directCount,
      viaAllCount,
      totalCount: directCount + viaAllCount,
      directActiveAtSeq: directActiveKeys.has(edgeKey),
      viaAllActiveAtSeq: viaAllActiveKeys.has(edgeKey),
    });
  }
  edges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

  const threadGroups = buildSwarmThreadGroups(swarm, otherTitle);
  const threads: SwarmThreadAtSeq[] = threadGroups.map((group) => {
    const groupMembers = group.memberNames
      .map((name) => memberByName.get(name))
      .filter((m): m is SwarmMemberAtSeq => Boolean(m));
    const totalCount = groupMembers.length;
    const doneCount = groupMembers.filter((m) => m.done || m.retired).length;
    const activeCount = groupMembers.filter((m) => m.active && !m.done && !m.retired).length;
    const status: SwarmThreadAtSeq["status"] =
      totalCount > 0 && doneCount === totalCount
        ? "complete"
        : activeCount > 0
          ? "active"
          : "pending";
    return {
      id: group.id,
      title: group.title,
      ...(group.goal ? { goal: group.goal } : {}),
      ...(group.isOther ? { isOther: true } : {}),
      members: groupMembers,
      doneCount,
      totalCount,
      activeCount,
      ratio: totalCount > 0 ? doneCount / totalCount : 0,
      status,
    };
  });

  const workers = members.filter((m) => m.role !== "coordinator");
  const totalWorkers = workers.length;
  const doneWorkers = workers.filter((m) => m.done || m.retired).length;
  const coordinator = members.find((m) => m.role === "coordinator");
  const currentMentions = new Set<string>(currentPost ? postMentionTargets(currentPost) : []);

  return {
    seq,
    head,
    title: swarm.plan?.goal?.title || swarm.title || swarm.swarmId,
    live: swarm.live,
    visiblePosts,
    currentPost,
    speaker: currentPost?.agent,
    currentMentions,
    members,
    memberByName,
    coordinator,
    threads,
    totalWorkers,
    doneWorkers,
    edges,
    allMentionCount,
  };
}

/* ============================================================================
 * Visual-Width-Aware Label Clamping (Latin + CJK safe)
 * ============================================================================ */

function charVisualWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xff60)
  ) {
    return 1.7;
  }
  return 1;
}

export function visualTextWidth(text: string): number {
  let sum = 0;
  for (const ch of text) sum += charVisualWidth(ch);
  return sum;
}

export function clampVisualLabel(text: string, maxUnits: number): string {
  const trimmed = text.trim();
  if (visualTextWidth(trimmed) <= maxUnits) return trimmed;
  const budget = Math.max(1, maxUnits - 0.9);
  let out = "";
  let used = 0;
  for (const ch of trimmed) {
    const w = charVisualWidth(ch);
    if (used + w > budget) break;
    out += ch;
    used += w;
  }
  return `${out || trimmed.slice(0, 1)}…`;
}

/* ============================================================================
 * Pure SVG Hive Honeycomb Layout (Desktop-Aligned: Coordinator + Thread Hexes)
 * ============================================================================ */

const SQRT3 = Math.sqrt(3);
const HIVE_GAP_RATIO = 0.09;

/** Ring-1 (6 hexes) and Ring-2 (12 hexes) flat-top axial coordinates around `(0, 0)`, 12 o'clock clockwise. */
const HIVE_RING_COORDS: ReadonlyArray<readonly [q: number, r: number]> = [
  [0, -1],
  [1, -1],
  [1, 0],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [0, -2],
  [1, -2],
  [2, -2],
  [2, -1],
  [2, 0],
  [1, 1],
  [0, 2],
  [-1, 2],
  [-2, 2],
  [-2, 1],
  [-2, 0],
  [-1, -1],
];

export interface HiveMemberSlot {
  member: SwarmMemberAtSeq;
  x: number;
  y: number;
  nodeRadius: number;
  shortLabel: string;
  labelFontSize: number;
  labelY: number;
  maxLabelWidth: number;
}

export interface HiveHexCell {
  id: string;
  kind: "coordinator" | "thread";
  q: number;
  r: number;
  cx: number;
  cy: number;
  radius: number;
  points: string;
  title: string;
  titleDisplay: string;
  titleFontSize: number;
  subtitle: string;
  status: "complete" | "active" | "pending" | "coordinator";
  doneCount: number;
  totalCount: number;
  members: HiveMemberSlot[];
  overflowCount: number;
  coordinator?: SwarmMemberAtSeq;
}

export interface HiveLayout {
  width: number;
  height: number;
  hexRadius: number;
  gap: number;
  cells: HiveHexCell[];
}

function flatTopHexPoints(cx: number, cy: number, radius: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const angle = (Math.PI / 3) * i;
    const x = cx + radius * Math.cos(angle);
    const y = cy + radius * Math.sin(angle);
    pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }
  return pts.join(" ");
}

/** Half-width of a flat-top hexagon of radius `R` at vertical offset `dy` from center. */
export function flatTopHexHalfWidthAt(radius: number, dy: number): number {
  const apothem = (radius * SQRT3) / 2;
  const ratio = Math.min(1, Math.abs(dy) / Math.max(1, apothem));
  return radius * (1 - 0.5 * ratio);
}

function layoutHexMembers(
  members: readonly SwarmMemberAtSeq[],
  cx: number,
  cy: number,
  radius: number,
): { slots: HiveMemberSlot[]; overflowCount: number } {
  if (members.length === 0) return { slots: [], overflowCount: 0 };

  const maxVisible = radius >= 66 ? 6 : 4;
  const visible = members.slice(0, maxVisible);
  const overflowCount = Math.max(0, members.length - visible.length);
  const count = visible.length;

  const isMultiRow = count >= 3;
  const nodeRadius = isMultiRow
    ? Math.max(4.8, Math.min(7.2, radius * 0.105))
    : Math.max(5.8, Math.min(8.4, radius * 0.13));
  const labelFontSize = radius < 46 ? 7.5 : radius < 64 ? 8.5 : 9;
  const charPx = labelFontSize * 0.62;
  const innerPad = 4;

  const placeRow = (
    rowMembers: readonly SwarmMemberAtSeq[],
    rowY: number,
    capUnits: number,
  ): HiveMemberSlot[] => {
    const n = rowMembers.length;
    const labelY = rowY + nodeRadius + labelFontSize + 0.5;
    const availHalf = Math.max(12, flatTopHexHalfWidthAt(radius, labelY - cy) - innerPad);

    if (n === 1) {
      const maxLabelWidth = availHalf * 2;
      const maxUnits = Math.min(capUnits, Math.max(3.5, Math.floor(maxLabelWidth / charPx)));
      return [
        {
          member: rowMembers[0]!,
          x: cx,
          y: rowY,
          nodeRadius,
          shortLabel: clampVisualLabel(rowMembers[0]!.name, maxUnits),
          labelFontSize,
          labelY,
          maxLabelWidth,
        },
      ];
    }

    if (n === 2) {
      // Balance gap between the 2 siblings and clearance to the slanted hex border.
      const offsetX = availHalf * 0.49;
      const slotW = Math.max(16, Math.min(offsetX * 2 - 3, (availHalf - offsetX) * 2));
      const maxUnits = Math.min(capUnits, Math.max(3.5, Math.floor(slotW / charPx)));
      return rowMembers.map((member, idx) => ({
        member,
        x: idx === 0 ? cx - offsetX : cx + offsetX,
        y: rowY,
        nodeRadius,
        shortLabel: clampVisualLabel(member.name, maxUnits),
        labelFontSize,
        labelY,
        maxLabelWidth: slotW,
      }));
    }

    // 3 in a row (only used on spacious hexes with radius >= 66).
    const offsetX = availHalf * 0.65;
    const slotW = Math.max(16, Math.min(offsetX - 3, (availHalf - offsetX) * 2));
    const maxUnits = Math.min(capUnits, Math.max(3.5, Math.floor(slotW / charPx)));
    return rowMembers.map((member, idx) => ({
      member,
      x: cx + (idx - 1) * offsetX,
      y: rowY,
      nodeRadius,
      shortLabel: clampVisualLabel(member.name, maxUnits),
      labelFontSize,
      labelY,
      maxLabelWidth: slotW,
    }));
  };

  if (count <= 2) {
    return {
      slots: placeRow(visible, cy + radius * 0.12, count === 1 ? 8 : 7),
      overflowCount,
    };
  }

  // Multi-row placement: 2+1 for 3, 2+2 for 4, 3+2 for 5, 3+3 for 6.
  const topCount = count <= 4 ? 2 : 3;
  const topRow = visible.slice(0, topCount);
  const bottomRow = visible.slice(topCount);
  const row1Y = cy - radius * 0.06;
  const row2Y = cy + radius * 0.37;

  return {
    slots: [
      ...placeRow(topRow, row1Y, 7),
      ...placeRow(bottomRow, row2Y, bottomRow.length === 1 ? 8 : 7),
    ],
    overflowCount,
  };
}

export interface ComputeHiveOptions {
  width: number;
  maxHeight?: number;
  hideInactive?: boolean;
  coordinatorLabel?: string;
}

/**
 * Computes a Desktop-aligned flat-top axial honeycomb layout:
 * Center Coordinator hex at `(0, 0)` surrounded by Thread hexes (`plan.threads` + `Other`).
 * Adjacent hexes are guaranteed strictly separated (`gap = radius * 0.09 > 0`) with zero label overflow.
 */
export function computeHiveLayout(
  derived: DerivedSwarmAtSeq,
  options: ComputeHiveOptions,
): HiveLayout {
  const width = Math.max(240, options.width);
  const coordinatorLabel = options.coordinatorLabel ?? "Coordinator";
  const hideInactive = Boolean(options.hideInactive);

  const visibleThreads = derived.threads
    .map((thread) => {
      if (!hideInactive) return thread;
      const kept = thread.members.filter(
        (m) => !m.retired || m.name === derived.speaker,
      );
      return { ...thread, members: kept };
    })
    .filter((thread, idx) => {
      if (!hideInactive) return true;
      const original = derived.threads[idx]!;
      return original.members.length === 0 || thread.members.length > 0;
    });

  const cellCoords: Array<{ q: number; r: number; thread?: SwarmThreadAtSeq }> = [
    { q: 0, r: 0 },
  ];
  visibleThreads.forEach((thread, idx) => {
    const coord = HIVE_RING_COORDS[idx] ?? [idx + 1, 0];
    cellCoords.push({ q: coord[0], r: coord[1], thread });
  });

  const unitStep = 1 + HIVE_GAP_RATIO;
  const unitPositions = cellCoords.map((entry) => ({
    ...entry,
    ux: unitStep * 1.5 * entry.q,
    uy: unitStep * SQRT3 * (entry.r + entry.q / 2),
  }));

  let minUX = Infinity;
  let maxUX = -Infinity;
  let minUY = Infinity;
  let maxUY = -Infinity;
  for (const pos of unitPositions) {
    minUX = Math.min(minUX, pos.ux - 1);
    maxUX = Math.max(maxUX, pos.ux + 1);
    minUY = Math.min(minUY, pos.uy - SQRT3 / 2);
    maxUY = Math.max(maxUY, pos.uy + SQRT3 / 2);
  }

  const spanX = Math.max(2, maxUX - minUX);
  const spanY = Math.max(SQRT3, maxUY - minUY);
  const pad = 12;
  const availW = Math.max(120, width - pad * 2);
  let hexRadius = Math.min(76, availW / spanX);
  if (options.maxHeight && options.maxHeight > pad * 2 + 40) {
    hexRadius = Math.min(hexRadius, (options.maxHeight - pad * 2) / spanY);
  }
  const gap = hexRadius * HIVE_GAP_RATIO;
  const height = Math.max(220, Math.ceil(spanY * hexRadius + pad * 2));

  const midUX = (minUX + maxUX) / 2;
  const midUY = (minUY + maxUY) / 2;
  const centerX = width / 2;
  const centerY = height / 2;

  const titleFontSize = hexRadius < 46 ? 8.5 : 9.5;
  const titleCharPx = titleFontSize * 0.62;
  const titleAvailW = Math.max(24, (flatTopHexHalfWidthAt(hexRadius, hexRadius * 0.52) - 6) * 2);
  const titleMaxUnits = Math.min(11, Math.max(5, Math.floor(titleAvailW / titleCharPx)));

  const coordTitleAvailW = Math.max(24, (flatTopHexHalfWidthAt(hexRadius, hexRadius * 0.14) - 6) * 2);
  const coordTitleMaxUnits = Math.min(12, Math.max(6, Math.floor(coordTitleAvailW / titleCharPx)));

  const cells: HiveHexCell[] = unitPositions.map((pos) => {
    const cx = centerX + (pos.ux - midUX) * hexRadius;
    const cy = centerY + (pos.uy - midUY) * hexRadius;
    const points = flatTopHexPoints(cx, cy, hexRadius);

    if (!pos.thread) {
      return {
        id: "__coordinator__",
        kind: "coordinator",
        q: pos.q,
        r: pos.r,
        cx,
        cy,
        radius: hexRadius,
        points,
        title: coordinatorLabel,
        titleDisplay: clampVisualLabel(coordinatorLabel, coordTitleMaxUnits),
        titleFontSize,
        subtitle: `${derived.doneWorkers}/${derived.totalWorkers}`,
        status: "coordinator",
        doneCount: derived.doneWorkers,
        totalCount: derived.totalWorkers,
        members: [],
        overflowCount: 0,
        ...(derived.coordinator ? { coordinator: derived.coordinator } : {}),
      };
    }

    const thread = pos.thread;
    const { slots, overflowCount } = layoutHexMembers(thread.members, cx, cy, hexRadius);
    return {
      id: thread.id,
      kind: "thread",
      q: pos.q,
      r: pos.r,
      cx,
      cy,
      radius: hexRadius,
      points,
      title: thread.title,
      titleDisplay: clampVisualLabel(thread.title, titleMaxUnits),
      titleFontSize,
      subtitle: `${thread.doneCount}/${thread.totalCount}`,
      status: thread.status,
      doneCount: thread.doneCount,
      totalCount: thread.totalCount,
      members: slots,
      overflowCount,
    };
  });

  return { width, height, hexRadius, gap, cells };
}

/* ============================================================================
 * Pure SVG Mentions Network Geometry (Rounded Pill Nodes + Direct vs viaAll)
 * ============================================================================ */

export interface MentionGraphNode {
  member: SwarmMemberAtSeq;
  x: number;
  y: number;
  width: number;
  height: number;
  label: string;
  fontSize: number;
}

export interface MentionGraphEdge {
  key: string;
  from: string;
  to: string;
  count: number;
  viaAll: boolean;
  activeAtSeq: boolean;
  strokeWidth: number;
  path: string;
  labelX: number;
  labelY: number;
}

export interface MentionGraphData {
  width: number;
  height: number;
  nodes: MentionGraphNode[];
  edges: MentionGraphEdge[];
  allMentionCount: number;
}

function clipToPillBoundary(
  x: number,
  y: number,
  halfW: number,
  halfH: number,
  tx: number,
  ty: number,
  margin: number,
): { x: number; y: number } {
  const dx = tx - x;
  const dy = ty - y;
  if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) return { x, y };
  const rx = halfW + margin;
  const ry = halfH + margin;
  const scaleX = Math.abs(dx) > 0.001 ? rx / Math.abs(dx) : Infinity;
  const scaleY = Math.abs(dy) > 0.001 ? ry / Math.abs(dy) : Infinity;
  const t = Math.min(scaleX, scaleY, 1);
  return { x: x + dx * t, y: y + dy * t };
}

export function buildMentionGraph(
  snapshot: SwarmSnapshot,
  opts: {
    width: number;
    height: number;
    hideInactive: boolean;
    expandAll: boolean;
    upToSeq?: number;
  },
): MentionGraphData {
  const { width, height, hideInactive, expandAll, upToSeq } = opts;
  if (width <= 0 || height <= 0) {
    return { width, height, nodes: [], edges: [], allMentionCount: 0 };
  }

  const derived = deriveSwarmAtSeq(snapshot, upToSeq);
  const visibleMembers = derived.members.filter((member) => {
    if (!member.appeared) return false;
    if (!hideInactive) return true;
    if (member.role === "coordinator") return true;
    if (!member.retired) return true;
    return derived.speaker === member.name;
  });

  if (visibleMembers.length === 0) {
    return { width, height, nodes: [], edges: [], allMentionCount: derived.allMentionCount };
  }

  const ordered = [...visibleMembers].sort((a, b) => {
    if (a.role !== b.role) return a.role === "coordinator" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const compact = ordered.length >= 10 || width < 340;
  const pillHeight = compact ? 22 : 24;
  const fontSize = ordered.length >= 10 ? 8.5 : width >= 460 ? 9.5 : 9;
  const charPx = fontSize * 0.62;
  const maxUnits = ordered.length >= 10 ? 5.5 : ordered.length >= 8 ? 6.5 : 7;

  const sized = ordered.map((member) => {
    const label = clampVisualLabel(member.name, maxUnits);
    const textPx = visualTextWidth(label) * charPx;
    const pillWidth = Math.ceil(Math.max(46, Math.min(92, 16 + textPx + 8)));
    return { member, label, pillWidth };
  });

  const maxPillW = Math.max(...sized.map((s) => s.pillWidth));
  const cx = width / 2;
  const cy = height / 2;
  const rx = ordered.length <= 2 ? Math.min(100, width * 0.28) : Math.max(36, width / 2 - maxPillW / 2 - 10);
  const ry = ordered.length <= 2 ? Math.min(68, height * 0.24) : Math.max(36, height / 2 - pillHeight / 2 - 14);

  const nodes: MentionGraphNode[] = sized.map(({ member, label, pillWidth }, index) => {
    if (sized.length === 1) {
      return { member, x: cx, y: cy, width: pillWidth, height: pillHeight, label, fontSize };
    }
    const angle = -Math.PI / 2 + (2 * Math.PI * index) / sized.length;
    return {
      member,
      x: cx + rx * Math.cos(angle),
      y: cy + ry * Math.sin(angle),
      width: pillWidth,
      height: pillHeight,
      label,
      fontSize,
    };
  });

  const nodeMap = new Map(nodes.map((node) => [node.member.name, node]));
  const directPairs = new Set<string>();
  for (const edge of derived.edges) {
    if (edge.directCount > 0 && nodeMap.has(edge.from) && nodeMap.has(edge.to)) {
      directPairs.add(`${edge.from}\0${edge.to}`);
    }
  }

  const edges: MentionGraphEdge[] = [];
  const pushEdge = (
    from: string,
    to: string,
    count: number,
    viaAll: boolean,
    activeAtSeq: boolean,
    extraBend: number,
    hasSibling: boolean,
  ) => {
    const src = nodeMap.get(from);
    const dst = nodeMap.get(to);
    if (!src || !dst) return;

    const dx = dst.x - src.x;
    const dy = dst.y - src.y;
    const dist = Math.hypot(dx, dy) || 1;
    const nx = -dy / dist;
    const ny = dx / dist;

    const hasReverse = directPairs.has(`${to}\0${from}`);
    const baseBend = hasReverse ? Math.min(24, dist * 0.16) : Math.min(12, dist * 0.08);
    const bend = baseBend + extraBend;

    const midX = (src.x + dst.x) / 2;
    const midY = (src.y + dst.y) / 2;
    const ctrlX = midX + nx * bend;
    const ctrlY = midY + ny * bend;

    const start = clipToPillBoundary(src.x, src.y, src.width / 2, src.height / 2, ctrlX, ctrlY, 2);
    const end = clipToPillBoundary(dst.x, dst.y, dst.width / 2, dst.height / 2, ctrlX, ctrlY, 6);

    const t = hasSibling ? (viaAll ? 0.64 : 0.36) : hasReverse ? 0.44 : 0.5;
    const omt = 1 - t;
    const labelX = omt * omt * start.x + 2 * omt * t * ctrlX + t * t * end.x;
    const labelY = omt * omt * start.y + 2 * omt * t * ctrlY + t * t * end.y;
    const strokeWidth = Number(
      Math.min(3.4, Math.max(1.15, 1.15 + Math.log2(Math.max(1, count)) * 0.85)).toFixed(2),
    );

    edges.push({
      key: `${from}->${to}${viaAll ? ":all" : ""}`,
      from,
      to,
      count,
      viaAll,
      activeAtSeq,
      strokeWidth,
      path: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
      labelX,
      labelY,
    });
  };

  for (const edge of derived.edges) {
    if (!nodeMap.has(edge.from) || !nodeMap.has(edge.to)) continue;
    const hasBoth = expandAll && edge.directCount > 0 && edge.viaAllCount > 0;
    if (edge.directCount > 0) {
      pushEdge(edge.from, edge.to, edge.directCount, false, edge.directActiveAtSeq, 0, hasBoth);
    }
    if (expandAll && edge.viaAllCount > 0) {
      pushEdge(edge.from, edge.to, edge.viaAllCount, true, edge.viaAllActiveAtSeq, hasBoth ? 28 : 0, hasBoth);
    }
  }

  return { width, height, nodes, edges, allMentionCount: derived.allMentionCount };
}

export interface SwarmReplayFrame {
  seq: number;
  total: number;
  currentPost?: SwarmPost;
  speaker?: string;
  mentions: ReadonlySet<string>;
}

export function replaySwarmAtSeq(snapshot: SwarmSnapshot, seq: number): SwarmReplayFrame {
  const posts = snapshot.posts;
  const total = Math.max(snapshot.head, posts.length > 0 ? posts[posts.length - 1]!.seq : 0);
  if (posts.length === 0) {
    return { seq: 0, total: 0, mentions: new Set() };
  }
  const clamped = Math.max(posts[0]!.seq, Math.min(seq, posts[posts.length - 1]!.seq));
  let currentPost: SwarmPost | undefined;
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    if (posts[i]!.seq <= clamped) {
      currentPost = posts[i]!;
      break;
    }
  }
  const mentions = new Set<string>(currentPost ? postMentionTargets(currentPost) : []);
  return {
    seq: currentPost?.seq ?? clamped,
    total,
    currentPost,
    speaker: currentPost?.agent,
    mentions,
  };
}
