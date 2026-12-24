import type {
  SwarmMember,
  SwarmMemberState,
  SwarmPost,
  SwarmScreenshot,
  SwarmSnapshot,
} from "@linkshell/wire";
import { desktopPalette } from "../../theme";

/**
 * Pure data derivation, Hive honeycomb axial geometry, Mentions Bézier layout,
 * and standalone SVG export for the Antigravity Swarm Board.
 */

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
  model?: string;
  postedWithoutMention: boolean;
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
  status: "complete" | "active" | "pending";
}

export interface SwarmMentionEdge {
  from: string;
  to: string;
  directCount: number;
  viaAllCount: number;
  totalCount: number;
}

export interface DerivedSwarmAtSeq {
  seq: number;
  head: number;
  title: string;
  live: boolean;
  visiblePosts: SwarmPost[];
  members: SwarmMemberAtSeq[];
  memberByName: Map<string, SwarmMemberAtSeq>;
  coordinator?: SwarmMemberAtSeq;
  threads: SwarmThreadAtSeq[];
  totalWorkers: number;
  doneWorkers: number;
  edges: SwarmMentionEdge[];
  allMentionCount: number;
  elapsed: string;
}

export interface HiveMemberPosition {
  member: SwarmMemberAtSeq;
  x: number;
  y: number;
  shortLabel: string;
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
  titleLines: string[];
  subtitle: string;
  status: "complete" | "active" | "pending" | "coordinator";
  doneCount: number;
  totalCount: number;
  members: HiveMemberPosition[];
  coordinator?: SwarmMemberAtSeq;
}

export interface HiveLayout {
  width: number;
  height: number;
  minX: number;
  minY: number;
  viewBox: string;
  cells: HiveHexCell[];
}

export interface MentionsNodeLayout {
  member: SwarmMemberAtSeq;
  x: number;
  y: number;
  width: number;
  height: number;
  label: string;
}

export interface MentionsEdgeLayout {
  id: string;
  from: string;
  to: string;
  count: number;
  viaAll: boolean;
  strokeWidth: number;
  path: string;
  labelX: number;
  labelY: number;
}

export interface MentionsLayout {
  width: number;
  height: number;
  viewBox: string;
  nodes: MentionsNodeLayout[];
  edges: MentionsEdgeLayout[];
  allMentionCount: number;
}

export type SwarmGraphMode = "hive" | "mentions";

const AVATAR_TONE_COUNT = 8;

/** Deterministic warm-palette avatar tone index (`0..7`), coordinator always `0`. */
export function swarmMemberToneIndex(name: string): number {
  if (name === "coordinator") return 0;
  let hash = 2166136261;
  for (let i = 0; i < name.length; i += 1) {
    hash = Math.imul(hash ^ name.charCodeAt(i), 16777619);
  }
  return 1 + ((hash >>> 0) % (AVATAR_TONE_COUNT - 1));
}

/** Merges an incremental `afterSeq` snapshot cleanly into an existing snapshot. */
export function mergeSwarmSnapshot(
  prev: SwarmSnapshot | null,
  incoming: SwarmSnapshot,
): SwarmSnapshot {
  if (!prev || prev.swarmId !== incoming.swarmId || incoming.sinceSeq === 0) {
    const sorted = [...incoming.posts].sort((a, b) => a.seq - b.seq);
    return {
      ...incoming,
      posts: sorted,
    };
  }
  const bySeq = new Map<number, SwarmPost>();
  for (const post of prev.posts) {
    bySeq.set(post.seq, post);
  }
  for (const post of incoming.posts) {
    bySeq.set(post.seq, post);
  }
  const mergedPosts = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return {
    ...incoming,
    sinceSeq: 0,
    posts: mergedPosts,
  };
}

/** Parses either ISO-8601 or `"YYYY-MM-DD HH:MM:SS"` board timestamps to epoch ms. */
export function parseSwarmTimestamp(value?: string): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?$/.test(trimmed)
    ? trimmed.replace(/\s+/, "T")
    : trimmed;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Formats compact `HH:mm` clock display for board post headers. */
export function formatSwarmPostTime(value?: string): string {
  if (!value) return "";
  const trimmed = value.trim();
  const localMatch = /^\d{4}-\d{2}-\d{2}[ T](\d{2}:\d{2})(?::\d{2})?$/.exec(trimmed);
  if (localMatch) {
    return localMatch[1]!;
  }
  const ms = parseSwarmTimestamp(trimmed);
  if (ms === null) return "";
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** Formats elapsed span like `45s`, `14m`, or `2h 55m`. */
export function formatElapsedDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

/** Computes elapsed duration from earliest post (or `createdAt`) up to `upToSeq`. */
export function formatSwarmElapsed(
  posts: readonly SwarmPost[],
  upToSeq?: number,
  createdAt?: string,
): string {
  let firstMs: number | null = null;
  let lastMs: number | null = null;

  for (const post of posts) {
    if (upToSeq !== undefined && post.seq > upToSeq) continue;
    const ms = parseSwarmTimestamp(post.time);
    if (ms === null) continue;
    if (firstMs === null || ms < firstMs) firstMs = ms;
    if (lastMs === null || ms > lastMs) lastMs = ms;
  }

  if (firstMs === null) {
    firstMs = parseSwarmTimestamp(createdAt);
  }
  if (firstMs === null || lastMs === null || lastMs <= firstMs) {
    return "";
  }
  return formatElapsedDurationMs(lastMs - firstMs);
}

/** Extracts all unique screenshots across board posts in chronological order. */
export function extractAllScreenshots(posts: readonly SwarmPost[]): SwarmScreenshot[] {
  const seen = new Set<string>();
  const out: SwarmScreenshot[] = [];
  for (const post of posts) {
    if (!post.screenshots?.length) continue;
    for (const shot of post.screenshots) {
      const key = `${shot.seq}:${shot.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(shot);
    }
  }
  return out;
}

/** Strips fenced code blocks and inline code spans before scanning `#N` references. */
function stripCodeBlocks(text: string): string {
  return text
    .replace(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2[ \t]*(?=\n|$)/g, "$1 ")
    .replace(/`[^`\n]+`/g, " ");
}

/** Extracts unique referenced `#seq` numbers present in a post's prose. */
export function extractPostSeqReferences(
  text: string,
  ownSeq: number,
  validSeqs: ReadonlySet<number>,
): number[] {
  const stripped = stripCodeBlocks(text);
  const seen = new Set<number>();
  const refs: number[] = [];
  const re = /(?<![A-Za-z0-9_&#/])#(\d{1,5})\b/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stripped)) !== null) {
    const num = Number(match[1]);
    if (!Number.isInteger(num) || num <= 0 || num === ownSeq) continue;
    if (!validSeqs.has(num) || seen.has(num)) continue;
    seen.add(num);
    refs.push(num);
  }
  return refs;
}

/** Compacts a workspace path to `mode · ...tail` for member cards. */
export function formatMemberWorkspace(member: Pick<SwarmMember, "workspaceMode" | "workspace">): string {
  const parts: string[] = [];
  if (member.workspaceMode && member.workspaceMode !== "inherit") {
    parts.push(member.workspaceMode);
  }
  if (member.workspace) {
    const normalized = member.workspace.replace(/\\/g, "/").replace(/\/+$/, "");
    const segments = normalized.split("/").filter(Boolean);
    const tail =
      segments.length > 2
        ? `…/${segments.slice(-2).join("/")}`
        : normalized;
    parts.push(tail);
  }
  return parts.join(" · ");
}

/** Groups non-coordinator workers into `plan.threads` plus an automatic `Other` group. */
export function buildSwarmThreadGroups(
  swarm: SwarmSnapshot,
  otherTitle = "Other",
): SwarmThreadGroup[] {
  const knownWorkers = swarm.members.filter((m) => m.role !== "coordinator");
  const assigned = new Set<string>();
  const groups: SwarmThreadGroup[] = [];

  for (const thread of swarm.plan?.threads ?? []) {
    const memberNames: string[] = [];
    for (const name of thread.tasks) {
      if (!name || name === "coordinator" || assigned.has(name)) continue;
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

function hasDoneTag(post: SwarmPost): boolean {
  if (post.tags?.includes("done")) return true;
  return /\[done\]/i.test(stripCodeBlocks(post.text));
}

/**
 * Pure Snapshot-at-Seq derivation powering Hive & Mentions playback scrubbing.
 */
export function deriveSwarmAtSeq(
  swarm: SwarmSnapshot,
  requestedSeq: number,
  otherTitle = "Other",
): DerivedSwarmAtSeq {
  const head = Math.max(
    swarm.head,
    swarm.posts.length > 0 ? swarm.posts[swarm.posts.length - 1]!.seq : 0,
  );
  const seq = head === 0 ? 0 : Math.max(1, Math.min(head, Math.round(requestedSeq)));
  const atHead = seq >= head;
  const visiblePosts = swarm.posts.filter((post) => post.seq <= seq);

  // Gather every known member (canonical roster + any post author/mentioned handle).
  const baseByName = new Map<string, SwarmMember>();
  for (const member of swarm.members) {
    baseByName.set(member.name, member);
  }

  const appearedSet = new Set<string>();
  const postCountByAgent = new Map<string, number>();
  const lastPostSeqByAgent = new Map<string, number>();
  const lastDoneSeqByAgent = new Map<string, number>();
  const lastBriefToAgent = new Map<string, number>();
  const postedWithoutMentionSet = new Set<string>();

  const directCounts = new Map<string, number>();
  const allSenders: Array<{ agent: string; seq: number }> = [];
  let allMentionCount = 0;

  if (baseByName.has("coordinator")) {
    appearedSet.add("coordinator");
  }

  for (const post of visiblePosts) {
    appearedSet.add(post.agent);
    postCountByAgent.set(post.agent, (postCountByAgent.get(post.agent) ?? 0) + 1);
    lastPostSeqByAgent.set(post.agent, post.seq);

    if (hasDoneTag(post)) {
      lastDoneSeqByAgent.set(post.agent, post.seq);
    }

    const mentions = post.mentions ?? [];
    if (mentions.length === 0) {
      postedWithoutMentionSet.add(post.agent);
    }

    let hasAll = false;
    for (const target of mentions) {
      if (target === "all") {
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
      }
    }

    if (hasAll) {
      allMentionCount += 1;
      allSenders.push({ agent: post.agent, seq: post.seq });
    }
  }

  // Ensure every member from roster and threads is represented.
  const allNames = new Set<string>(baseByName.keys());
  for (const name of appearedSet) {
    allNames.add(name);
  }
  for (const thread of swarm.plan?.threads ?? []) {
    for (const name of thread.tasks) {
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

    const retired = atHead
      ? Boolean(base?.killed || base?.state === "killed")
      : false;

    const doneByPost = lastDoneSeq > 0 && lastDoneSeq >= lastBriefSeq;
    const done =
      role === "worker"
        ? doneByPost || (atHead && retired)
        : doneByPost;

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

    const active = atHead
      ? state === "working"
      : appeared && !done;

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
      ...(base?.task ?? swarm.plan?.tasks?.[name]
        ? { task: base?.task ?? swarm.plan?.tasks?.[name] }
        : {}),
      ...(base?.model ? { model: base.model } : {}),
      postedWithoutMention: postedWithoutMentionSet.has(name),
    };
    members.push(entry);
    memberByName.set(name, entry);
  }

  // Stable order: coordinator first, then alphabetical for deterministic graph geometry.
  members.sort((a, b) => {
    if (a.role !== b.role) return a.role === "coordinator" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  // Expand @all broadcasts to every other appeared member.
  const viaAllCounts = new Map<string, number>();
  for (const broadcast of allSenders) {
    for (const member of members) {
      if (!member.appeared || member.name === broadcast.agent) continue;
      const edgeKey = `${broadcast.agent}\0${member.name}`;
      viaAllCounts.set(edgeKey, (viaAllCounts.get(edgeKey) ?? 0) + 1);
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
      status,
    };
  });

  const workers = members.filter((m) => m.role !== "coordinator");
  const totalWorkers = workers.length;
  const doneWorkers = workers.filter((m) => m.done || m.retired).length;

  return {
    seq,
    head,
    title: swarm.plan?.goal?.title || swarm.title || swarm.swarmId,
    live: swarm.live,
    visiblePosts,
    members,
    memberByName,
    coordinator: memberByName.get("coordinator"),
    threads,
    totalWorkers,
    doneWorkers,
    edges,
    allMentionCount,
    elapsed: formatSwarmElapsed(swarm.posts, seq, swarm.createdAt),
  };
}

/** Ring-1 and Ring-2 flat-top axial coordinates around `(0, 0)`, starting at 12 o'clock clockwise. */
const HIVE_RING_COORDS: ReadonlyArray<readonly [q: number, r: number]> = [
  // Ring 1 (6 hexes)
  [0, -1],
  [1, -1],
  [1, 0],
  [0, 1],
  [-1, 1],
  [-1, 0],
  // Ring 2 overflow (12 hexes)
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

const SQRT3 = Math.sqrt(3);

function flatTopHexPoints(cx: number, cy: number, radius: number): string {
  const coords: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const angle = (Math.PI / 3) * i;
    const vx = cx + radius * Math.cos(angle);
    const vy = cy + radius * Math.sin(angle);
    coords.push(`${vx.toFixed(2)},${vy.toFixed(2)}`);
  }
  return coords.join(" ");
}

function wrapHexTitle(title: string, maxCharsPerLine = 16, maxLines = 2): string[] {
  const words = title.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [""];
  const lines: string[] = [];
  let current = "";

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxCharsPerLine) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      if (lines.length === maxLines - 1) {
        const rest = [word, ...words.slice(words.indexOf(word) + 1)].join(" ");
        lines.push(
          rest.length > maxCharsPerLine
            ? `${rest.slice(0, maxCharsPerLine - 1)}…`
            : rest,
        );
        return lines;
      }
      current = word.length > maxCharsPerLine ? `${word.slice(0, maxCharsPerLine - 1)}…` : word;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, maxLines);
}

function truncateHexMemberLabel(name: string, maxLen: number): string {
  if (name.length <= maxLen) return name;
  return `${name.slice(0, Math.max(1, maxLen - 1))}…`;
}

function layoutHexMembers(
  members: readonly SwarmMemberAtSeq[],
  cx: number,
  cy: number,
  radius: number,
): HiveMemberPosition[] {
  const visible = members.slice(0, 6);
  const count = visible.length;
  if (count === 0) return [];

  if (count === 1) {
    const only = visible[0]!;
    return [
      {
        member: only,
        x: cx,
        y: cy + radius * 0.2,
        shortLabel: truncateHexMemberLabel(only.name, 10),
      },
    ];
  }

  if (count === 2) {
    const gap = Math.max(66, radius * 0.72);
    const startX = cx - gap / 2;
    return visible.map((member, idx) => ({
      member,
      x: startX + idx * gap,
      y: cy + radius * 0.18,
      shortLabel: truncateHexMemberLabel(member.name, 8),
    }));
  }

  // Wrap 3+ members into two rows so labels never collide horizontally inside hex edges.
  const topCount = count <= 4 ? 2 : 3;
  const bottomCount = count - topCount;
  const maxLabelChars = count <= 4 ? 8 : 7;
  const topGap =
    topCount === 2 ? Math.max(66, radius * 0.72) : Math.max(48, radius * 0.49);
  const bottomGap =
    bottomCount === 1
      ? 0
      : bottomCount === 2
        ? Math.max(64, radius * 0.66)
        : Math.max(46, radius * 0.45);
  const topStartX = cx - ((topCount - 1) * topGap) / 2;
  const bottomStartX = cx - ((bottomCount - 1) * bottomGap) / 2;
  const row1Y = cy - radius * 0.02;
  const row2Y = cy + radius * 0.37;

  return visible.map((member, idx) => {
    const shortLabel = truncateHexMemberLabel(member.name, maxLabelChars);
    if (idx < topCount) {
      return {
        member,
        x: topStartX + idx * topGap,
        y: row1Y,
        shortLabel,
      };
    }
    const bIdx = idx - topCount;
    return {
      member,
      x: bottomStartX + bIdx * bottomGap,
      y: row2Y,
      shortLabel,
    };
  });
}

export interface ComputeHiveOptions {
  radius?: number;
  gap?: number;
  coordinatorLabel?: string;
  doneRatioText?: string;
}

/**
 * Computes exact flat-top axial honeycomb layout for the Hive graph view.
 */
export function computeHiveLayout(
  derived: DerivedSwarmAtSeq,
  options?: ComputeHiveOptions,
): HiveLayout {
  const radius = options?.radius ?? 102;
  const gap = options?.gap ?? 8;
  const step = radius + gap;
  const coordinatorLabel = options?.coordinatorLabel ?? "Coordinator";
  const doneRatioText =
    options?.doneRatioText ?? `${derived.doneWorkers} / ${derived.totalWorkers}`;

  const cells: HiveHexCell[] = [
    {
      id: "__coordinator__",
      kind: "coordinator",
      q: 0,
      r: 0,
      cx: 0,
      cy: 0,
      radius,
      points: flatTopHexPoints(0, 0, radius),
      title: coordinatorLabel,
      titleLines: [coordinatorLabel],
      subtitle: doneRatioText,
      status: "coordinator",
      doneCount: derived.doneWorkers,
      totalCount: derived.totalWorkers,
      members: [],
      ...(derived.coordinator ? { coordinator: derived.coordinator } : {}),
    },
  ];

  derived.threads.forEach((thread, index) => {
    const coord = HIVE_RING_COORDS[index] ?? [index + 1, 0];
    const [q, r] = coord;
    const cx = step * 1.5 * q;
    const cy = step * SQRT3 * (r + q / 2);

    cells.push({
      id: thread.id,
      kind: "thread",
      q,
      r,
      cx,
      cy,
      radius,
      points: flatTopHexPoints(cx, cy, radius),
      title: thread.title,
      titleLines: wrapHexTitle(thread.title, 15, 2),
      subtitle: `${thread.doneCount}/${thread.totalCount}`,
      status: thread.status,
      doneCount: thread.doneCount,
      totalCount: thread.totalCount,
      members: layoutHexMembers(thread.members, cx, cy, radius),
    });
  });

  const pad = 24;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const cell of cells) {
    minX = Math.min(minX, cell.cx - cell.radius - pad);
    maxX = Math.max(maxX, cell.cx + cell.radius + pad);
    minY = Math.min(minY, cell.cy - (cell.radius * SQRT3) / 2 - pad);
    maxY = Math.max(maxY, cell.cy + (cell.radius * SQRT3) / 2 + pad);
  }

  const width = Math.max(320, Math.ceil(maxX - minX));
  const height = Math.max(260, Math.ceil(maxY - minY));

  return {
    width,
    height,
    minX,
    minY,
    viewBox: `${minX.toFixed(1)} ${minY.toFixed(1)} ${width} ${height}`,
    cells,
  };
}

export interface ComputeMentionsOptions {
  hideInactive?: boolean;
  expandAll?: boolean;
  width?: number;
  height?: number;
}

function truncateNodeLabel(name: string, maxLen = 13): string {
  if (name.length <= maxLen) return name;
  return `${name.slice(0, maxLen - 1)}…`;
}

/** Clips a ray from `(x, y)` toward `(tx, ty)` to the boundary of a rounded rectangle centered at `(x, y)`. */
function clipToPillBoundary(
  x: number,
  y: number,
  halfW: number,
  halfH: number,
  tx: number,
  ty: number,
  margin = 4,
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

/**
 * Computes circular Mentions network geometry with curved quadratic Bézier edges.
 */
export function computeMentionsLayout(
  derived: DerivedSwarmAtSeq,
  options?: ComputeMentionsOptions,
): MentionsLayout {
  const hideInactive = Boolean(options?.hideInactive);
  const expandAll = Boolean(options?.expandAll);
  const width = options?.width ?? 640;
  const height = options?.height ?? 440;
  const centerX = width / 2;
  const centerY = height / 2;

  const filteredMembers = derived.members.filter((member) => {
    if (!member.appeared) return false;
    if (hideInactive && member.retired) return false;
    return true;
  });

  const ordered = [...filteredMembers].sort((a, b) => {
    if (a.role !== b.role) return a.role === "coordinator" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const pillHeight = 30;
  const rx = ordered.length <= 2 ? 140 : Math.min(228, width * 0.36);
  const ry = ordered.length <= 2 ? 95 : Math.min(168, height * 0.38);

  const nodes: MentionsNodeLayout[] = ordered.map((member, index) => {
    const label = truncateNodeLabel(member.name, 13);
    const pillWidth = Math.max(88, Math.min(128, 34 + label.length * 7));
    if (ordered.length === 1) {
      return { member, x: centerX, y: centerY, width: pillWidth, height: pillHeight, label };
    }
    const angle = -Math.PI / 2 + (index / ordered.length) * Math.PI * 2;
    return {
      member,
      x: centerX + rx * Math.cos(angle),
      y: centerY + ry * Math.sin(angle),
      width: pillWidth,
      height: pillHeight,
      label,
    };
  });

  const nodeByName = new Map<string, MentionsNodeLayout>();
  for (const node of nodes) {
    nodeByName.set(node.member.name, node);
  }

  const directPairSet = new Set<string>();
  for (const edge of derived.edges) {
    if (edge.directCount > 0 && nodeByName.has(edge.from) && nodeByName.has(edge.to)) {
      directPairSet.add(`${edge.from}\0${edge.to}`);
    }
  }

  const renderedEdges: MentionsEdgeLayout[] = [];

  const pushEdge = (
    fromName: string,
    toName: string,
    count: number,
    viaAll: boolean,
    extraBend: number,
    hasSiblingEdge: boolean,
  ) => {
    const source = nodeByName.get(fromName);
    const target = nodeByName.get(toName);
    if (!source || !target) return;

    const dx = target.x - source.x;
    const dy = target.y - source.y;
    const dist = Math.hypot(dx, dy) || 1;
    const nx = -dy / dist;
    const ny = dx / dist;

    const hasReverse = directPairSet.has(`${toName}\0${fromName}`);
    const baseBend = hasReverse ? 24 : 10;
    const bend = baseBend + extraBend;

    const midX = (source.x + target.x) / 2;
    const midY = (source.y + target.y) / 2;
    const ctrlX = midX + nx * bend;
    const ctrlY = midY + ny * bend;

    const start = clipToPillBoundary(
      source.x,
      source.y,
      source.width / 2,
      source.height / 2,
      ctrlX,
      ctrlY,
      2,
    );
    const end = clipToPillBoundary(
      target.x,
      target.y,
      target.width / 2,
      target.height / 2,
      ctrlX,
      ctrlY,
      6,
    );

    const t = hasSiblingEdge
      ? viaAll
        ? 0.62
        : 0.38
      : hasReverse
        ? 0.44
        : 0.5;
    const omt = 1 - t;
    const labelX = omt * omt * start.x + 2 * omt * t * ctrlX + t * t * end.x;
    const labelY = omt * omt * start.y + 2 * omt * t * ctrlY + t * t * end.y;

    const strokeWidth = Number(
      Math.min(4.5, Math.max(1.2, 1.2 + Math.log2(Math.max(1, count)) * 1.1)).toFixed(2),
    );

    renderedEdges.push({
      id: `${fromName}->${toName}${viaAll ? ":all" : ""}`,
      from: fromName,
      to: toName,
      count,
      viaAll,
      strokeWidth,
      path: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
      labelX,
      labelY,
    });
  };

  for (const edge of derived.edges) {
    if (!nodeByName.has(edge.from) || !nodeByName.has(edge.to)) continue;
    const hasBoth = expandAll && edge.directCount > 0 && edge.viaAllCount > 0;
    if (edge.directCount > 0) {
      pushEdge(edge.from, edge.to, edge.directCount, false, 0, hasBoth);
    }
    if (expandAll && edge.viaAllCount > 0) {
      pushEdge(edge.from, edge.to, edge.viaAllCount, true, hasBoth ? 32 : 0, hasBoth);
    }
  }

  return {
    width,
    height,
    viewBox: `0 0 ${width} ${height}`,
    nodes,
    edges: renderedEdges,
    allMentionCount: derived.allMentionCount,
  };
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export interface ExportSwarmSvgOptions {
  theme?: "light" | "dark";
  hideInactive?: boolean;
  expandAll?: boolean;
  coordinatorLabel?: string;
  doneRatioText?: string;
}

/**
 * Generates a clean, standalone SVG document snapshot for Export SVG.
 */
export function generateSwarmGraphSvg(
  mode: SwarmGraphMode,
  derived: DerivedSwarmAtSeq,
  options?: ExportSwarmSvgOptions,
): string {
  const idx = options?.theme === "dark" ? 1 : 0;
  const bg = desktopPalette.plain![idx];
  const card = desktopPalette.card![idx];
  const fg = desktopPalette.label![idx];
  const fg2 = desktopPalette.secondaryLabel![idx];
  const fg3 = desktopPalette.tertiaryLabel![idx];
  const border = desktopPalette.separatorStrong![idx];
  const ok = desktopPalette.ok![idx];
  const okSoft = desktopPalette.okSoft![idx];
  const accent = desktopPalette.accent![idx];
  const accentSoft = desktopPalette.accentSoft![idx];
  const fontFamily =
    "Inter, -apple-system, BlinkMacSystemFont, 'SF Pro Text', system-ui, sans-serif";

  if (mode === "hive") {
    const layout = computeHiveLayout(derived, {
      coordinatorLabel: options?.coordinatorLabel,
      doneRatioText: options?.doneRatioText,
    });
    const headerHeight = 40;
    const minY = layout.minY - headerHeight;
    const totalHeight = layout.height + headerHeight;

    const hexMarkup = layout.cells
      .map((cell) => {
        const fill =
          cell.status === "complete"
            ? okSoft
            : cell.status === "active"
              ? accentSoft
              : card;
        const stroke =
          cell.status === "complete"
            ? ok
            : cell.status === "active"
              ? accent
              : border;

        const titleBaseY =
          cell.kind === "coordinator" ? cell.cy + 14 : cell.cy - cell.radius * 0.55;
        const titleLines = cell.titleLines
          .map(
            (line, lineIdx) =>
              `<text x="${cell.cx.toFixed(1)}" y="${(titleBaseY + lineIdx * 14).toFixed(1)}" text-anchor="middle" font-size="12" font-weight="600" fill="${fg}">${escapeXml(line)}</text>`,
          )
          .join("");

        const subtitleY =
          cell.kind === "coordinator"
            ? cell.cy + 31
            : titleBaseY + cell.titleLines.length * 14 + 2;
        const subtitle = `<text x="${cell.cx.toFixed(1)}" y="${subtitleY.toFixed(1)}" text-anchor="middle" font-size="11" fill="${fg3}">${escapeXml(cell.subtitle)}</text>`;

        const membersMarkup = cell.members
          .map(({ member, x, y, shortLabel }) => {
            const dotFill = member.retired
              ? fg3
              : member.active
                ? accent
                : ok;
            const opacity = member.retired || !member.appeared ? ' opacity="0.52"' : "";
            return `<g${opacity}><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="10" fill="${card}" stroke="${border}" stroke-width="1" /><circle cx="${(x + 7).toFixed(1)}" cy="${(y - 7).toFixed(1)}" r="3.2" fill="${dotFill}" /><text x="${x.toFixed(1)}" y="${(y + 20).toFixed(1)}" text-anchor="middle" font-size="10.5" fill="${fg2}">${escapeXml(shortLabel)}</text></g>`;
          })
          .join("");

        return `<g><polygon points="${cell.points}" fill="${fill}" stroke="${stroke}" stroke-width="1.5" />${titleLines}${subtitle}${membersMarkup}</g>`;
      })
      .join("");

    return [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${layout.minX.toFixed(1)} ${minY.toFixed(1)} ${layout.width} ${totalHeight}" width="${layout.width}" height="${totalHeight}" font-family="${escapeXml(fontFamily)}">`,
      `<rect x="${layout.minX.toFixed(1)}" y="${minY.toFixed(1)}" width="${layout.width}" height="${totalHeight}" fill="${bg}" />`,
      `<text x="${(layout.minX + 18).toFixed(1)}" y="${(minY + 25).toFixed(1)}" font-size="13" font-weight="600" fill="${fg}">${escapeXml(derived.title)}</text>`,
      hexMarkup,
      `</svg>`,
    ].join("");
  }

  const layout = computeMentionsLayout(derived, {
    hideInactive: options?.hideInactive,
    expandAll: options?.expandAll,
  });
  const headerHeight = 36;
  const totalHeight = layout.height + headerHeight;

  const edgesMarkup = layout.edges
    .map((edge) => {
      const dash = edge.viaAll ? ' stroke-dasharray="4 4"' : "";
      const label =
        edge.count >= 2
          ? `<g><rect x="${(edge.labelX - 10).toFixed(1)}" y="${(edge.labelY - 8).toFixed(1)}" width="20" height="16" rx="4" fill="${bg}" /><text x="${edge.labelX.toFixed(1)}" y="${(edge.labelY + 4).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="600" fill="${fg2}">${edge.count}</text></g>`
          : "";
      return `<path d="${edge.path}" fill="none" stroke="${fg3}" stroke-opacity="0.65" stroke-width="${edge.strokeWidth}"${dash} marker-end="url(#ls-swarm-arrow)" />${label}`;
    })
    .join("");

  const nodesMarkup = layout.nodes
    .map((node) => {
      const x = node.x - node.width / 2;
      const y = node.y - node.height / 2;
      const dash = node.member.retired ? ' stroke-dasharray="3 3"' : "";
      const dotFill = node.member.retired
        ? fg3
        : node.member.active
          ? accent
          : ok;
      const opacity = node.member.retired ? ' opacity="0.64"' : "";
      return `<g${opacity}><rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${node.width}" height="${node.height}" rx="15" fill="${card}" stroke="${border}" stroke-width="1.2"${dash} /><circle cx="${(x + 14).toFixed(1)}" cy="${node.y.toFixed(1)}" r="3.5" fill="${dotFill}" /><text x="${(x + 24).toFixed(1)}" y="${(node.y + 4).toFixed(1)}" font-size="11" font-weight="500" fill="${fg}">${escapeXml(node.label)}</text></g>`;
    })
    .join("");

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${layout.width} ${totalHeight}" width="${layout.width}" height="${totalHeight}" font-family="${escapeXml(fontFamily)}">`,
    `<defs><marker id="ls-swarm-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="${fg3}" /></marker></defs>`,
    `<rect x="0" y="0" width="${layout.width}" height="${totalHeight}" fill="${bg}" />`,
    `<text x="18" y="24" font-size="13" font-weight="600" fill="${fg}">${escapeXml(derived.title)}</text>`,
    `<g transform="translate(0, ${headerHeight})">${edgesMarkup}${nodesMarkup}</g>`,
    `</svg>`,
  ].join("");
}
