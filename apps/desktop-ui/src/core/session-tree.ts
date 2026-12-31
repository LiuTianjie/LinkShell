import { createStore } from "zustand/vanilla";
import { projectLocation, sessionDisplayState, sessionHasActiveWork, sessionNeedsAttention as coreNeedsAttention, sessionStateLabel, t as coreT, userMessageText, type ProjectGroup } from "@linkshell/client-core";
import type { ProjectSummary, SessionSummary } from "@linkshell/wire";
import { getDesktopLocale, type Locale } from "./i18n";
import { DESKTOP_LOCAL, STORAGE_KEYS, readLocal, saveLocal, subscribeStorageReady } from "./storage";

type ProjectScope = "computer" | "all";

/** The phone and the dock badge use the same rule (client-core). */
export function sessionNeedsAttention(session: SessionSummary): boolean {
  return coreNeedsAttention(session);
}

/** 等你确认 / 等你回答 / 等你处理, by the rule the phone uses too (client-core `sessionDisplayState`). */
export function waitingLabel(session: SessionSummary, locale: Locale = getDesktopLocale()): string {
  const state = sessionDisplayState(session);
  return sessionStateLabel(state === "waiting-approval" || state === "waiting-answer" ? state : "needs-you", locale);
}

/** Offline, unconfirmed, failed and idle sessions all stay in the project tree ("recent"). */
export function sessionGroup(session: SessionSummary): "waiting" | "running" | "recent" {
  if (sessionNeedsAttention(session)) return "waiting";
  return sessionDisplayState(session) === "running" ? "running" : "recent";
}

export function stripMarkdownNoise(text: string): string {
  return text
    .replace(/```[\w+-]*/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)\s]*\)?/g, "$1")
    .replace(/!?\[([^\]]*)$/g, "$1")
    .replace(/<((?:https?|mailto):[^>\s]+)>/g, "$1")
    .replace(/`([^`]*)`?/g, "$1")
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?!\w)/g, "$1$2")
    .replace(/(^|[^\w_])_(?=\S)([^_]*?\S)_(?!\w)/g, "$1$2")
    .replace(/\*\*|__|~~/g, "")
    .replace(/(^|\s)#{1,6}(?=\s)/g, "$1")
    .replace(/^\s*(?:>\s*)+/, "")
    .replace(/^\s*[-*+]\s+/, "")
    .replace(/\|?(?:\s*:?-{3,}:?\s*\|)+(?:\s*:?-{3,}:?\s*)?/g, " ")
    .replace(/\s*\|\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function previewText(raw: string): string {
  let text = userMessageText([{ type: "text", text: raw }]);
  if (/^#\s*Files mentioned by the user:/i.test(text)) {
    text = /##\s*My request:\s*([\s\S]*)$/i.exec(text)?.[1] ?? "";
  }
  return stripMarkdownNoise(text);
}

export function sessionTitle(session: Pick<SessionSummary, "title" | "preview" | "activity">): string {
  // Agents often title a session with its first message as written; show it as text, not markup.
  const written = session.title?.trim();
  const explicit = written ? stripMarkdownNoise(written) || written : undefined;
  if (explicit) return explicit;
  const preview = previewText(session.preview ?? "");
  return preview ? preview.slice(0, 80) : coreT(getDesktopLocale(), "session.untitled");
}

const RUNNING_SORT_BUCKET_MS = 60_000;

function sessionSortTimestamp(session: SessionSummary): number {
  const raw = session.updatedAt ?? session.createdAt;
  return sessionHasActiveWork(session)
    ? Math.floor(raw / RUNNING_SORT_BUCKET_MS) * RUNNING_SORT_BUCKET_MS
    : raw;
}

function byRecencyDesc(a: SessionSummary, b: SessionSummary): number {
  return (
    sessionSortTimestamp(b) - sessionSortTimestamp(a) ||
    b.createdAt - a.createdAt ||
    a.id.localeCompare(b.id)
  );
}

function byPinnedThenRecency(
  pinnedSessionIds?: ReadonlySet<string>,
): (a: SessionSummary, b: SessionSummary) => number {
  if (!pinnedSessionIds || pinnedSessionIds.size === 0) return byRecencyDesc;
  return (a, b) => {
    const aPinned = pinnedSessionIds.has(a.id);
    const bPinned = pinnedSessionIds.has(b.id);
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    return byRecencyDesc(a, b);
  };
}

function pinnedIdsForComputer(
  computerKey: string,
  pinnedSessionKeys?: ReadonlySet<string>,
): Set<string> | undefined {
  if (!pinnedSessionKeys || pinnedSessionKeys.size === 0) return undefined;
  const prefix = `${computerKey}:`;
  let ids: Set<string> | undefined;
  for (const key of pinnedSessionKeys) {
    if (!key.startsWith(prefix)) continue;
    const sessionId = key.slice(prefix.length);
    if (!sessionId) continue;
    if (!ids) ids = new Set<string>();
    ids.add(sessionId);
  }
  return ids;
}

/**
 * Selects genuinely active top-level sessions for the sidebar's Active section:
 * only sessions waiting for user action (`waiting`) or actively running (`running`).
 * Idle, errored, or offline sessions stay in the project tree and are never listed as active.
 */
export function selectActiveSidebarSessions(
  sessions: readonly SessionSummary[],
): SessionSummary[] {
  const live = sessions.filter((session) => !session.archived);
  const liveIds = new Set(live.map((session) => session.id));
  const topLevel = live.filter(
    (session) => !(session.parentId && liveIds.has(session.parentId)),
  );
  const waitingTier = topLevel
    .filter((session) => sessionGroup(session) === "waiting")
    .sort(byRecencyDesc);
  const runningTier = topLevel
    .filter((session) => sessionGroup(session) === "running")
    .sort(byRecencyDesc);
  return [...waitingTier, ...runningTier];
}

/** Workspace container folders directly under `$HOME` that never absorb sibling child repos. */
const HOME_CONTAINER_DIRS = new Set([
  "projects",
  "project",
  "code",
  "repos",
  "repositories",
  "dev",
  "developer",
  "work",
  "workspace",
  "workspaces",
  "src",
  "source",
  "github",
  "gitlab",
  "bitbucket",
  "documents",
  "desktop",
  "downloads",
  "sites",
  "www",
]);

/** Container folders directly under an external volume or drive root (e.g. `/Volumes/Data/app/*`, `D:\app\*`). */
const VOLUME_CONTAINER_DIRS = new Set([
  ...HOME_CONTAINER_DIRS,
  "app",
  "apps",
  "git",
  "gitrepos",
]);

/** Ephemeral / sub-run / worktree directory markers that roll up to their enclosing project root. */
const EPHEMERAL_DIR_MARKERS = new Set([
  "runs",
  "run",
  ".worktrees",
  "worktrees",
  ".claude",
  ".codex",
  ".agents",
  "output",
  "outputs",
  "artifacts",
  "evals",
  "benchmarks",
  "logs",
  "tmp",
  "temp",
]);

interface ParsedOsPath {
  kind: "posix" | "win-drive" | "win-unc" | "relative";
  prefix: string;
  sep: "/" | "\\";
  caseInsensitive: boolean;
  segments: string[];
}

function parseOsPath(raw: string): ParsedOsPath {
  const trimmed = raw.trim();
  const winDrive = /^([A-Za-z]:)(?:[\\/]+(.*))?$/.exec(trimmed);
  if (winDrive) {
    const sep: "/" | "\\" = trimmed.includes("\\") ? "\\" : "/";
    const segments = (winDrive[2] ?? "").split(/[\\/]+/).filter(Boolean);
    return {
      kind: "win-drive",
      prefix: winDrive[1]!,
      sep,
      caseInsensitive: true,
      segments,
    };
  }
  const winUnc = /^(\\\\[^\\/]+[\\/][^\\/]+)(?:[\\/]+(.*))?$/.exec(trimmed);
  if (winUnc) {
    const prefix = winUnc[1]!.replace(/[\\/]/g, "\\");
    const segments = (winUnc[2] ?? "").split(/[\\/]+/).filter(Boolean);
    return {
      kind: "win-unc",
      prefix,
      sep: "\\",
      caseInsensitive: true,
      segments,
    };
  }
  if (trimmed.startsWith("/")) {
    return {
      kind: "posix",
      prefix: "",
      sep: "/",
      caseInsensitive: false,
      segments: trimmed.split(/\/+/).filter(Boolean),
    };
  }
  const sep: "/" | "\\" = trimmed.includes("\\") ? "\\" : "/";
  return {
    kind: "relative",
    prefix: "",
    sep,
    caseInsensitive: false,
    segments: trimmed.split(/[\\/]+/).filter(Boolean),
  };
}

function formatParsedPath(parsed: ParsedOsPath, segments: readonly string[]): string {
  if (parsed.kind === "win-drive") {
    return segments.length === 0
      ? `${parsed.prefix}${parsed.sep}`
      : `${parsed.prefix}${parsed.sep}${segments.join(parsed.sep)}`;
  }
  if (parsed.kind === "win-unc") {
    return segments.length === 0
      ? parsed.prefix
      : `${parsed.prefix}\\${segments.join("\\")}`;
  }
  if (parsed.kind === "posix") {
    return segments.length === 0 ? "/" : `/${segments.join("/")}`;
  }
  return segments.join(parsed.sep);
}

function normalizeProjectPathKey(cwd: string): string {
  const parsed = parseOsPath(cwd);
  const canonical = formatParsedPath(parsed, parsed.segments).replace(/\\/g, "/");
  return parsed.caseInsensitive ? canonical.toLowerCase() : canonical;
}

/**
 * Canonical fold/React key for a project group so Windows drive-letter case (`C:` vs `c:`)
 * and path separators (`\` vs `/`) never split or reset expand/collapse state.
 */
export function projectFoldKey(
  groupOrKey: string | Pick<ProjectGroup, "key" | "cwd" | "generated">,
): string {
  if (typeof groupOrKey === "string") {
    if (groupOrKey === "__computer__") return groupOrKey;
    if (groupOrKey.startsWith("codex-chats:")) {
      return `codex-chats:${normalizeProjectPathKey(groupOrKey.slice("codex-chats:".length))}`;
    }
    return normalizeProjectPathKey(groupOrKey);
  }
  if (groupOrKey.generated) {
    const raw = groupOrKey.key.startsWith("codex-chats:")
      ? groupOrKey.key.slice("codex-chats:".length)
      : (groupOrKey.cwd || groupOrKey.key);
    return `codex-chats:${normalizeProjectPathKey(raw)}`;
  }
  return normalizeProjectPathKey(groupOrKey.cwd || groupOrKey.key);
}

function parseHomeDir(homeDir: string | undefined): ParsedOsPath | undefined {
  if (!homeDir?.trim()) return undefined;
  const parsed = parseOsPath(homeDir);
  if (parsed.segments.length === 0 || parsed.kind === "relative") return undefined;
  return parsed;
}

function matchesHomePrefix(parsed: ParsedOsPath, home: ParsedOsPath): boolean {
  if (parsed.kind !== home.kind || parsed.segments.length < home.segments.length) return false;
  if (parsed.caseInsensitive) {
    if (parsed.prefix.toLowerCase() !== home.prefix.toLowerCase()) return false;
    for (let i = 0; i < home.segments.length; i++) {
      if (parsed.segments[i]!.toLowerCase() !== home.segments[i]!.toLowerCase()) return false;
    }
    return true;
  }
  if (parsed.prefix !== home.prefix) return false;
  for (let i = 0; i < home.segments.length; i++) {
    if (parsed.segments[i] !== home.segments[i]) return false;
  }
  return true;
}

function detectHomeSegmentLength(parsed: ParsedOsPath, parsedHome?: ParsedOsPath): number | undefined {
  if (parsedHome && matchesHomePrefix(parsed, parsedHome)) {
    return parsedHome.segments.length;
  }
  const { kind, segments } = parsed;
  if (kind === "posix") {
    if ((segments[0] === "Users" || segments[0] === "home") && segments.length >= 2) {
      return 2;
    }
    // Common cloud/mounted Linux home roots (e.g. /data/home/<user>, /var/home/<user>).
    if (
      segments.length >= 3 &&
      segments[1] === "home" &&
      /^(?:data\d*|var|mnt|srv|opt|volume\d*)$/i.test(segments[0]!)
    ) {
      return 3;
    }
    if (segments[0] === "root") {
      return 1;
    }
    return undefined;
  }
  if (kind === "win-drive") {
    if (segments[0]?.toLowerCase() === "users" && segments.length >= 2) {
      return 2;
    }
  }
  return undefined;
}

function isTwoLevelHomeContainer(first: string, second: string | undefined): boolean {
  if (!second) return false;
  const a = first.toLowerCase();
  const b = second.toLowerCase();
  return (
    (a === "documents" && (b === "github" || b === "projects")) ||
    (a === "developer" && b === "projects") ||
    // Visual Studio's default: %USERPROFILE%\source\repos\<solution>.
    (a === "source" && b === "repos")
  );
}

/** OneDrive moves Desktop and Documents under itself ("OneDrive", "OneDrive - Company"). */
function isCloudHomeSegment(segment: string | undefined): boolean {
  return segment !== undefined && /^onedrive(?:\s*-\s*.+)?$/i.test(segment);
}

/**
 * How many leading segments a project's root has at least: a path is never cut shorter than this,
 * and a directory shorter than this (the home directory, Desktop, a drive's top-level `code`,
 * `/tmp`) never takes the projects below it as its own, even with a session opened in it.
 */
function minimumProjectDepth(parsed: ParsedOsPath, parsedHome?: ParsedOsPath): number {
  const { segments } = parsed;
  const homeLen = detectHomeSegmentLength(parsed, parsedHome);
  if (homeLen !== undefined) {
    let at = homeLen;
    if (parsed.kind === "win-drive" && isCloudHomeSegment(segments[at])) at += 1;
    const s1 = segments[at];
    const s2 = segments[at + 1];
    const s3 = segments[at + 2];
    if (s1 === undefined) return at + 1;
    if (parsed.kind === "win-drive" && s1.toLowerCase() === "appdata" && s2?.toLowerCase() === "local" && s3?.toLowerCase() === "temp") return at + 4;
    if (isTwoLevelHomeContainer(s1, s2)) return at + 3;
    if (HOME_CONTAINER_DIRS.has(s1.toLowerCase())) return at + 2;
    return at + 1;
  }
  if (parsed.kind === "posix") {
    if (segments[0] === "tmp") return 2;
    if (segments[0] === "private" && segments[1] === "tmp") return 3;
    if (segments[0] === "var" && segments[1] === "folders") return 6;
    // External drives & mount points act like Windows drive roots: `/Volumes/Data/project/Glance`
    // and `/Volumes/Data/app/Loupe` keep sibling projects separate instead of folding into `project`/`app`.
    if (segments[0] === "Volumes" || segments[0] === "mnt") {
      const s1 = segments[2];
      const s2 = segments[3];
      if (s1 && isTwoLevelHomeContainer(s1, s2)) return 5;
      if (s1 && VOLUME_CONTAINER_DIRS.has(s1.toLowerCase())) return 4;
      return 3;
    }
    if (segments[0] === "media" && segments.length >= 3) {
      const s1 = segments[3];
      const s2 = segments[4];
      if (s1 && isTwoLevelHomeContainer(s1, s2)) return 6;
      if (s1 && VOLUME_CONTAINER_DIRS.has(s1.toLowerCase())) return 5;
      return 4;
    }
    if (/^(?:data\d*|srv|opt)$/i.test(segments[0] ?? "")) {
      const s1 = segments[1];
      if (s1 && VOLUME_CONTAINER_DIRS.has(s1.toLowerCase())) return 3;
    }
    return 2;
  }
  if (parsed.kind === "win-drive") {
    const first = segments[0]?.toLowerCase();
    const second = segments[1]?.toLowerCase();
    if (first === "windows" && second === "temp") return 3;
    if (first && isTwoLevelHomeContainer(first, second)) return 3;
    // D:\code\shop or D:\app\Loupe: a top-level folder named like a place for projects is one, not a project.
    if (first !== undefined && (first === "temp" || first === "tmp" || VOLUME_CONTAINER_DIRS.has(first))) return 2;
    return 1;
  }
  return 1;
}

/**
 * A working directory without what is only a run of the project in it: cut at the first
 * `runs` / `output` / `.claude` / `.worktrees` / dated or numbered folder, to the folder that
 * holds it. (Not to a folder a fixed number of levels below the home directory: that made
 * `OneDrive`, or Visual Studio's `source\repos`, the project of everything inside it.)
 */
function projectBaseSegments(parsed: ParsedOsPath, parsedHome?: ParsedOsPath): string[] {
  const { segments } = parsed;
  const floor = minimumProjectDepth(parsed, parsedHome);
  if (segments.length <= floor) return segments;
  let cut = segments.length;
  for (let idx = floor; idx < segments.length; idx++) {
    const seg = segments[idx]!;
    if (isEphemeralMarker(seg) || isShardOrDatedSegment(seg)) { cut = idx; break; }
  }
  const base = segments.slice(0, cut);
  while (base.length > floor) {
    const tail = base[base.length - 1]!;
    if (isEphemeralMarker(tail) || isShardOrDatedSegment(tail) || isNumericShardSegment(tail)) base.pop();
    else break;
  }
  return base;
}

function isEphemeralMarker(segment: string): boolean {
  return EPHEMERAL_DIR_MARKERS.has(segment.toLowerCase());
}

function isShardOrDatedSegment(segment: string): boolean {
  return (
    /^\d{8}[-_]/.test(segment) ||
    /^(?:run|step|shard|batch|task|attempt|trial)[-_]?\d+$/i.test(segment)
  );
}

function isNumericShardSegment(segment: string): boolean {
  return /^\d+$/.test(segment);
}

interface ConsolidatedProjectRoot {
  key: string;
  cwd: string;
  name: string;
  generated: boolean;
  /** The directory without its run folders, before any ancestor took it in. */
  candidateRootCwd?: string;
  candidateRootKey?: string;
}

interface ProjectGitContext {
  /** Exact normalized `cwd` -> canonical `gitRoot` reported by the host. */
  gitRootByCwd: Map<string, string>;
  /** Distinct known `gitRoot` paths sorted longest-first so nested repos match their innermost root. */
  sortedGitRoots: Array<{ key: string; cwd: string }>;
  /** Normalized project cwds known to belong to a git repo (have `branch` or `gitRoot`). */
  gitProjectKeys: Set<string>;
  /** Normalized project cwds explicitly seen in `projects` with neither `branch` nor `gitRoot`. */
  nonGitProjectKeys: Set<string>;
}

function buildProjectGitContext(projects: readonly ProjectSummary[]): ProjectGitContext | undefined {
  if (projects.length === 0) return undefined;
  const gitRootByCwd = new Map<string, string>();
  const uniqueRoots = new Map<string, string>();
  const gitProjectKeys = new Set<string>();
  const nonGitProjectKeys = new Set<string>();
  for (const project of projects) {
    if (projectLocation(project.cwd).generated) continue;
    const cwdKey = normalizeProjectPathKey(project.cwd);
    const root = project.gitRoot?.trim();
    if (root) {
      gitRootByCwd.set(cwdKey, root);
      const rootKey = normalizeProjectPathKey(root);
      if (!uniqueRoots.has(rootKey)) uniqueRoots.set(rootKey, root);
      gitProjectKeys.add(cwdKey);
      gitProjectKeys.add(rootKey);
    } else if (project.branch?.trim()) {
      gitProjectKeys.add(cwdKey);
    } else {
      nonGitProjectKeys.add(cwdKey);
    }
  }
  for (const key of gitProjectKeys) nonGitProjectKeys.delete(key);
  if (uniqueRoots.size === 0 && gitProjectKeys.size === 0) return undefined;
  const sortedGitRoots = [...uniqueRoots.entries()]
    .map(([key, cwd]) => ({ key, cwd }))
    .sort((a, b) => b.key.length - a.key.length);
  return { gitRootByCwd, sortedGitRoots, gitProjectKeys, nonGitProjectKeys };
}

function resolveGitRootFromContext(
  cwd: string,
  explicitGitRoot: string | undefined,
  context: ProjectGitContext | undefined,
): string | undefined {
  const direct = explicitGitRoot?.trim();
  if (direct) return direct;
  if (!context) return undefined;
  const cwdKey = normalizeProjectPathKey(cwd);
  const mapped = context.gitRootByCwd.get(cwdKey);
  if (mapped) return mapped;
  for (const entry of context.sortedGitRoots) {
    if (cwdKey === entry.key) return entry.cwd;
    if (entry.key === "/" ? cwdKey.startsWith("/") : cwdKey.startsWith(`${entry.key}/`)) {
      return entry.cwd;
    }
  }
  return undefined;
}

/**
 * The project a working directory is shown under, without mutating any `SessionSummary.cwd`.
 *
 * Precedence:
 * 1. Authoritative host `gitRoot` (when present): a git repo always maps to its own top-level
 *    root so sibling repos are never swallowed by a parent container folder, matching mobile.
 * 2. Run folders are cut off (`projectBaseSegments`): `shop/runs/20261112-x/03` is `shop`.
 * 3. With `explicitRoots`, a non-git subfolder rolls up to the topmost qualifying ancestor
 *    at or below `minimumProjectDepth`, never allowing a known non-git folder to swallow a
 *    git repository inside it.
 */
export function consolidateProjectRoot(
  cwd: string,
  explicitRoots?: ReadonlySet<string>,
  homeDir?: string,
  gitContext?: ProjectGitContext,
  explicitGitRoot?: string,
): ConsolidatedProjectRoot {
  const location = projectLocation(cwd);
  if (location.generated) {
    return {
      key: `codex-chats:${location.key}`,
      cwd: location.key,
      name: location.name ?? "Codex Chats",
      generated: true,
    };
  }

  const resolvedGitRoot = resolveGitRootFromContext(cwd, explicitGitRoot, gitContext);
  if (resolvedGitRoot) {
    const parsedRoot = parseOsPath(resolvedGitRoot);
    const rootCwd = formatParsedPath(parsedRoot, parsedRoot.segments) || resolvedGitRoot;
    const rootKey = normalizeProjectPathKey(rootCwd);
    return {
      key: rootCwd,
      cwd: rootCwd,
      name: parsedRoot.segments[parsedRoot.segments.length - 1] || rootCwd,
      generated: false,
      candidateRootCwd: rootCwd,
      candidateRootKey: rootKey,
    };
  }

  const parsed = parseOsPath(cwd);
  if (parsed.segments.length === 0) {
    const rootCwd = formatParsedPath(parsed, parsed.segments) || cwd;
    return { key: rootCwd, cwd: rootCwd, name: rootCwd, generated: false };
  }

  const parsedHome = parseHomeDir(homeDir);
  const base = projectBaseSegments(parsed, parsedHome);
  const baseCwd = formatParsedPath(parsed, base);
  const baseKey = normalizeProjectPathKey(baseCwd);
  const rawKey = normalizeProjectPathKey(cwd);
  const childIsGitRepo = Boolean(
    gitContext && (gitContext.gitProjectKeys.has(baseKey) || gitContext.gitProjectKeys.has(rawKey)),
  );
  let resolved = base;
  if (explicitRoots !== undefined && explicitRoots.size > 0) {
    const floor = minimumProjectDepth(parsed, parsedHome);
    for (let length = Math.max(1, floor); length < base.length; length++) {
      const ancestor = base.slice(0, length);
      const ancestorKey = normalizeProjectPathKey(formatParsedPath(parsed, ancestor));
      if (!explicitRoots.has(ancestorKey)) continue;
      // A known non-git folder (e.g. a workspace directory with sessions directly in it)
      // must never swallow a git repository nested beneath it, even on legacy/offline hosts.
      if (childIsGitRepo && gitContext?.nonGitProjectKeys.has(ancestorKey)) continue;
      resolved = ancestor;
      break;
    }
  }

  const resolvedCwd = formatParsedPath(parsed, resolved);
  return {
    key: resolvedCwd,
    cwd: resolvedCwd,
    name: resolved[resolved.length - 1] || resolvedCwd,
    generated: false,
    candidateRootCwd: baseCwd,
    candidateRootKey: baseKey,
  };
}

export interface DesktopProjectGroup extends ProjectGroup {
  running: number;
}

export interface DesktopSessionTree {
  active: SessionSummary[];
  groups: DesktopProjectGroup[];
}

interface DesktopSessionTreeOptions {
  now?: number;
  /** The computer's real `$HOME` directory (`machine.home`), so non-standard homes never swallow child projects. */
  homeDir?: string;
  /** Pinned session IDs on this computer, sorted gracefully ahead of unpinned sessions. */
  pinnedSessionIds?: ReadonlySet<string>;
  /** Cross-computer pinned session keys (`computerKey:sessionId`). */
  pinnedSessionKeys?: ReadonlySet<string>;
}

/**
 * Builds the sidebar's active working set and consolidated project tree.
 * Projects and sessions sort by most recent activity descending (`lastActiveAt` / `updatedAt`),
 * with 1-minute bucketing for streaming `running` sessions so rows never swap mid-turn,
 * and archived session counts subtracted so all-archived projects disappear cleanly.
 */
export function desktopSessionTree(
  projects: ProjectSummary[],
  sessions: SessionSummary[],
  options?: DesktopSessionTreeOptions,
): DesktopSessionTree {
  const homeDir = options?.homeDir;
  const live = sessions.filter((session) => !session.archived);
  const gitContext = buildProjectGitContext(projects);

  // Pass 1: every project's and live session's directory, without its run folders. A directory
  // goes to the topmost of these above it (`consolidateProjectRoot`).
  const explicitCandidateRoots = new Set<string>();
  const registerExplicitRoot = (rawCwd: string, explicitGitRoot?: string) => {
    const firstPass = consolidateProjectRoot(rawCwd, undefined, homeDir, gitContext, explicitGitRoot);
    if (!firstPass.generated && firstPass.candidateRootKey) explicitCandidateRoots.add(firstPass.candidateRootKey);
  };
  for (const project of projects) {
    registerExplicitRoot(project.cwd, project.gitRoot);
  }
  for (const session of live) {
    registerExplicitRoot(session.worktree?.source ?? session.cwd);
  }

  const archivedCountByGroup = new Map<string, number>();
  for (const session of sessions) {
    if (!session.archived) continue;
    const archivedCwd = session.worktree?.source ?? session.cwd;
    const root = consolidateProjectRoot(archivedCwd, explicitCandidateRoots, homeDir, gitContext);
    const mapKey = root.generated ? root.key : normalizeProjectPathKey(root.cwd);
    archivedCountByGroup.set(mapKey, (archivedCountByGroup.get(mapKey) ?? 0) + 1);
  }

  // Pass 2: Consolidate projects and live sessions into unified groups without mutating `session.cwd`.
  interface MutableGroup {
    group: DesktopProjectGroup;
    seenPaths: Set<string>;
    accumulatedProjectSessionCount: number;
    hasExactRootBranch: boolean;
    maxProjectCreatedAt?: number;
    maxProjectLastActiveAt: number;
    maxLiveCreatedAt?: number;
    maxLiveLastActiveAt?: number;
    maxLiveSortTimestamp?: number;
  }

  const byGroupKey = new Map<string, MutableGroup>();

  const ensureGroup = (
    rawCwd: string,
    seed: {
      explicitName?: string;
      branch?: string;
      gitRoot?: string;
      createdAt?: number;
      lastActiveAt: number;
    },
  ): MutableGroup => {
    const root = consolidateProjectRoot(rawCwd, explicitCandidateRoots, homeDir, gitContext, seed.gitRoot);
    const mapKey = root.generated ? root.key : normalizeProjectPathKey(root.cwd);
    const isExactRoot =
      !root.generated &&
      normalizeProjectPathKey(rawCwd) === normalizeProjectPathKey(root.cwd);

    let entry = byGroupKey.get(mapKey);
    if (!entry) {
      const preferredName = root.generated
        ? root.name
        : isExactRoot && seed.explicitName?.trim()
          ? seed.explicitName.trim()
          : root.name;
      entry = {
        group: {
          key: root.key,
          cwd: root.cwd,
          name: preferredName,
          generated: root.generated,
          branch: root.generated ? undefined : seed.branch,
          createdAt: seed.createdAt,
          lastActiveAt: seed.lastActiveAt,
          sessionCount: 0,
          paths: [],
          sessions: [],
          running: 0,
        },
        seenPaths: new Set<string>(),
        accumulatedProjectSessionCount: 0,
        hasExactRootBranch: Boolean(!root.generated && isExactRoot && seed.branch),
        maxProjectLastActiveAt: 0,
      };
      byGroupKey.set(mapKey, entry);
    } else {
      if (isExactRoot && seed.explicitName?.trim()) {
        entry.group.name = seed.explicitName.trim();
      }
      if (!root.generated && seed.branch) {
        if (isExactRoot && !entry.hasExactRootBranch) {
          entry.group.branch = seed.branch;
          entry.hasExactRootBranch = true;
        } else if (!entry.group.branch) {
          entry.group.branch = seed.branch;
        }
      }
      if (seed.createdAt !== undefined) {
        entry.group.createdAt =
          entry.group.createdAt === undefined
            ? seed.createdAt
            : Math.max(entry.group.createdAt, seed.createdAt);
      }
      entry.group.lastActiveAt = Math.max(
        entry.group.lastActiveAt,
        seed.lastActiveAt,
      );
    }
    return entry;
  };

  for (const project of projects) {
    const fallbackUpdated = (project as { updatedAt?: number }).updatedAt;
    const projectLastActive =
      typeof project.lastActiveAt === "number" && Number.isFinite(project.lastActiveAt)
        ? project.lastActiveAt
        : typeof fallbackUpdated === "number" && Number.isFinite(fallbackUpdated)
          ? fallbackUpdated
          : (project.createdAt ?? 0);
    const entry = ensureGroup(project.cwd, {
      explicitName: project.name,
      branch: project.branch,
      gitRoot: project.gitRoot,
      createdAt: project.createdAt,
      lastActiveAt: projectLastActive,
    });
    if (project.createdAt !== undefined) {
      entry.maxProjectCreatedAt =
        entry.maxProjectCreatedAt === undefined
          ? project.createdAt
          : Math.max(entry.maxProjectCreatedAt, project.createdAt);
    }
    entry.maxProjectLastActiveAt = Math.max(entry.maxProjectLastActiveAt, projectLastActive);
    const normPath = normalizeProjectPathKey(project.cwd);
    if (!entry.seenPaths.has(normPath)) {
      entry.seenPaths.add(normPath);
      entry.group.paths.push(project.cwd);
      entry.accumulatedProjectSessionCount += Math.max(0, project.sessionCount ?? 0);
    }
  }

  for (const session of live) {
    const projectCwd = session.worktree?.source ?? session.cwd;
    const sessionActiveAt = session.updatedAt ?? session.createdAt;
    const entry = ensureGroup(projectCwd, {
      createdAt: session.createdAt,
      lastActiveAt: sessionActiveAt,
    });
    entry.maxLiveCreatedAt =
      entry.maxLiveCreatedAt === undefined
        ? session.createdAt
        : Math.max(entry.maxLiveCreatedAt, session.createdAt);
    entry.maxLiveLastActiveAt =
      entry.maxLiveLastActiveAt === undefined
        ? sessionActiveAt
        : Math.max(entry.maxLiveLastActiveAt, sessionActiveAt);
    const bucketedSortTs = sessionSortTimestamp(session);
    entry.maxLiveSortTimestamp =
      entry.maxLiveSortTimestamp === undefined
        ? bucketedSortTs
        : Math.max(entry.maxLiveSortTimestamp, bucketedSortTs);
    const normPath = normalizeProjectPathKey(projectCwd);
    if (!entry.seenPaths.has(normPath)) {
      entry.seenPaths.add(normPath);
      entry.group.paths.push(projectCwd);
    }
    entry.group.sessions.push(session);
  }

  const pinnedSessionIds = options?.pinnedSessionIds;
  const sessionComparator = byPinnedThenRecency(pinnedSessionIds);
  const rankedGroups: Array<{
    group: DesktopProjectGroup;
    sortTimestamp: number;
    hasPinned: boolean;
  }> = [];
  for (const [mapKey, entry] of byGroupKey.entries()) {
    const ordered = [...entry.group.sessions].sort(sessionComparator);
    const archivedInGroup = archivedCountByGroup.get(mapKey) ?? 0;
    const effectiveProjectCount = Math.max(
      0,
      entry.accumulatedProjectSessionCount - archivedInGroup,
    );
    const totalCount =
      ordered.length > 0
        ? Math.max(effectiveProjectCount, ordered.length)
        : effectiveProjectCount;
    // Rule C: Drop zero-session and all-archived ghost directories.
    if (totalCount === 0 && ordered.length === 0) {
      continue;
    }
    const lastActiveAt =
      ordered.length > 0
        ? (entry.maxLiveLastActiveAt ?? entry.maxProjectLastActiveAt)
        : entry.maxProjectLastActiveAt;
    const createdAt = entry.maxLiveCreatedAt ?? entry.maxProjectCreatedAt;
    const sortTimestamp =
      ordered.length > 0
        ? (entry.maxLiveSortTimestamp ?? lastActiveAt)
        : lastActiveAt;
    const hasPinned = Boolean(
      pinnedSessionIds &&
        pinnedSessionIds.size > 0 &&
        ordered.some((session) => pinnedSessionIds.has(session.id)),
    );
    rankedGroups.push({
      sortTimestamp,
      hasPinned,
      group: {
        ...entry.group,
        createdAt,
        lastActiveAt,
        sessions: ordered,
        sessionCount: totalCount,
        running: ordered.filter((session) => sessionGroup(session) === "running").length,
      },
    });
  }

  rankedGroups.sort(
    (a, b) =>
      (a.hasPinned !== b.hasPinned ? (a.hasPinned ? -1 : 1) : 0) ||
      b.sortTimestamp - a.sortTimestamp ||
      (b.group.createdAt ?? 0) - (a.group.createdAt ?? 0) ||
      a.group.key.localeCompare(b.group.key),
  );

  return {
    active: selectActiveSidebarSessions(live),
    groups: rankedGroups.map((item) => item.group),
  };
}

export interface RecentSessionEntry {
  computerKey: string;
  session: SessionSummary;
  projectName: string;
  projectCwd: string;
}

/**
 * Returns non-archived top-level sessions ordered by most recent activity descending,
 * preserving the 1-minute running bucket so active streams never jump mid-turn.
 * Subagent children whose parent session is live are omitted; forked sessions remain visible.
 */
export function sortSessionsByRecentActivity(
  sessions: readonly SessionSummary[],
  pinnedSessionIds?: ReadonlySet<string>,
): SessionSummary[] {
  const live = sessions.filter((session) => !session.archived);
  const liveIds = new Set(live.map((session) => session.id));
  return live
    .filter((session) => !(session.parentId && liveIds.has(session.parentId)))
    .sort(byPinnedThenRecency(pinnedSessionIds));
}

/**
 * Builds a flat recency-ordered list of sessions for one computer, pairing each session with
 * its consolidated smart project name (e.g. `teachvideo` instead of a run-shard leaf `01`)
 * without mutating `SessionSummary.cwd`.
 */
export function recentSessionEntries(
  computerKey: string,
  projects: ProjectSummary[],
  sessions: SessionSummary[],
  options?: DesktopSessionTreeOptions,
): RecentSessionEntry[] {
  const effectivePinnedIds =
    options?.pinnedSessionIds ?? pinnedIdsForComputer(computerKey, options?.pinnedSessionKeys);
  const tree = desktopSessionTree(projects, sessions, {
    ...options,
    pinnedSessionIds: effectivePinnedIds,
  });
  const projectBySessionId = new Map<string, { name: string; cwd: string }>();
  for (const group of tree.groups) {
    for (const session of group.sessions) {
      projectBySessionId.set(session.id, { name: group.name, cwd: group.cwd });
    }
  }
  const ordered = sortSessionsByRecentActivity(sessions, effectivePinnedIds);
  return ordered.map((session) => {
    const resolved = projectBySessionId.get(session.id);
    if (resolved) {
      return {
        computerKey,
        session,
        projectName: resolved.name,
        projectCwd: resolved.cwd,
      };
    }
    const fallbackRoot = consolidateProjectRoot(
      session.worktree?.source ?? session.cwd,
      undefined,
      options?.homeDir,
    );
    return {
      computerKey,
      session,
      projectName: fallbackRoot.name,
      projectCwd: fallbackRoot.cwd,
    };
  });
}

/**
 * Builds a cross-computer flat recency-ordered session list for `scope === "all"`.
 */
export function sortComputerSessionsByRecentActivity(
  inputs: readonly ComputerSessionInput[],
  options?: DesktopSessionTreeOptions,
): RecentSessionEntry[] {
  const pinnedKeys = options?.pinnedSessionKeys;
  const entries: RecentSessionEntry[] = [];
  for (const input of inputs) {
    const compPinnedIds = pinnedIdsForComputer(input.key, pinnedKeys);
    const compEntries = recentSessionEntries(
      input.key,
      input.projects,
      input.sessions,
      {
        ...options,
        ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
        pinnedSessionIds: compPinnedIds,
      },
    );
    entries.push(...compEntries);
  }
  entries.sort((a, b) => {
    if (pinnedKeys && pinnedKeys.size > 0) {
      const aPinned = pinnedKeys.has(`${a.computerKey}:${a.session.id}`);
      const bPinned = pinnedKeys.has(`${b.computerKey}:${b.session.id}`);
      if (aPinned !== bPinned) return aPinned ? -1 : 1;
    }
    return byRecencyDesc(a.session, b.session) || a.computerKey.localeCompare(b.computerKey);
  });
  return entries;
}

/**
 * Resolves live (non-archived) pinned sessions in exact pin order (most recently pinned first)
 * for the sidebar's dedicated top `Pinned` (`已置顶`) section across single-computer or
 * cross-computer (`scope === "all"`) scopes, pairing each session with its consolidated
 * project name without mutating `SessionSummary.cwd`.
 */
export function resolvePinnedSidebarEntries(
  pinnedKeys: readonly string[],
  inputs: readonly ComputerSessionInput[],
): RecentSessionEntry[] {
  if (pinnedKeys.length === 0 || inputs.length === 0) return [];
  const entriesByKey = new Map<string, RecentSessionEntry>();

  for (const input of inputs) {
    const live = input.sessions.filter((session) => !session.archived);
    if (live.length === 0) continue;
    const prefix = `${input.key}:`;
    let hasPinnedInComputer = false;
    for (const pinnedKey of pinnedKeys) {
      if (pinnedKey.startsWith(prefix)) {
        hasPinnedInComputer = true;
        break;
      }
    }
    if (!hasPinnedInComputer) continue;

    const tree = desktopSessionTree(input.projects, input.sessions, {
      homeDir: input.homeDir,
    });
    const projectBySessionId = new Map<string, { name: string; cwd: string }>();
    for (const group of tree.groups) {
      for (const session of group.sessions) {
        projectBySessionId.set(session.id, { name: group.name, cwd: group.cwd });
      }
    }

    for (const session of live) {
      const fullKey = `${input.key}:${session.id}`;
      const resolved = projectBySessionId.get(session.id);
      if (resolved) {
        entriesByKey.set(fullKey, {
          computerKey: input.key,
          session,
          projectName: resolved.name,
          projectCwd: resolved.cwd,
        });
      } else {
        const fallbackRoot = consolidateProjectRoot(
          session.worktree?.source ?? session.cwd,
          undefined,
          input.homeDir,
        );
        entriesByKey.set(fullKey, {
          computerKey: input.key,
          session,
          projectName: fallbackRoot.name,
          projectCwd: fallbackRoot.cwd,
        });
      }
    }
  }

  const ordered: RecentSessionEntry[] = [];
  const seen = new Set<string>();
  for (const pinnedKey of pinnedKeys) {
    if (seen.has(pinnedKey)) continue;
    const entry = entriesByKey.get(pinnedKey);
    if (entry) {
      seen.add(pinnedKey);
      ordered.push(entry);
    }
  }
  return ordered;
}

interface SessionFamily {
  root: SessionSummary;
  children: SessionSummary[];
}

/** Nests forked and subagent child sessions (`parentId ?? forkedFrom`) under their oldest visible ancestor. */
export function sessionFamilies(
  sessions: SessionSummary[],
  pinnedSessionIds?: ReadonlySet<string>,
): SessionFamily[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const rootOf = (session: SessionSummary): SessionSummary => {
    const visited = new Set([session.id]);
    let current = session;
    for (;;) {
      const parentKey = current.parentId ?? current.forkedFrom;
      const parent = parentKey ? byId.get(parentKey) : undefined;
      if (!parent || visited.has(parent.id)) return current;
      visited.add(parent.id);
      current = parent;
    }
  };
  const byRoot = new Map<string, SessionFamily>();
  for (const session of sessions) {
    const root = rootOf(session);
    const family = byRoot.get(root.id) ?? { root, children: [] };
    if (session !== root) family.children.push(session);
    byRoot.set(root.id, family);
  }
  const comparator = byPinnedThenRecency(pinnedSessionIds);
  for (const family of byRoot.values()) {
    family.children.sort(comparator);
  }
  return [...byRoot.values()].sort((a, b) => comparator(a.root, b.root));
}

interface ProjectComputerInput {
  key: string;
  homeDir?: string;
  projects: ProjectSummary[];
  sessions: SessionSummary[];
}

interface CrossComputerProject {
  key: string;
  name: string;
  generated: boolean;
  createdAt: number;
  lastActiveAt: number;
  members: { computerKey: string; project: DesktopProjectGroup }[];
}

/** Groups matching project names across computers while preserving each computer's path and actions. */
export function crossComputerProjects(computers: ProjectComputerInput[]): CrossComputerProject[] {
  const grouped = new Map<string, CrossComputerProject>();
  for (const computer of [...computers].sort((a, b) => a.key.localeCompare(b.key))) {
    for (const project of desktopSessionTree(computer.projects, computer.sessions, { homeDir: computer.homeDir }).groups) {
      const key = JSON.stringify([project.generated, project.name]);
      const group: CrossComputerProject = grouped.get(key) ?? {
        key,
        name: project.name,
        generated: project.generated,
        createdAt: project.createdAt ?? 0,
        lastActiveAt: project.lastActiveAt ?? 0,
        members: [],
      };
      group.createdAt = Math.max(group.createdAt, project.createdAt ?? 0);
      group.lastActiveAt = Math.max(group.lastActiveAt, project.lastActiveAt ?? 0);
      group.members.push({ computerKey: computer.key, project });
      grouped.set(key, group);
    }
  }
  for (const group of grouped.values()) {
    group.members.sort(
      (a, b) => a.computerKey.localeCompare(b.computerKey) || a.project.key.localeCompare(b.project.key),
    );
  }
  return [...grouped.values()].sort(
    (a, b) =>
      b.lastActiveAt - a.lastActiveAt ||
      b.createdAt - a.createdAt ||
      a.key.localeCompare(b.key),
  );
}

export interface ComputerSessionInput {
  key: string;
  isLocal?: boolean;
  online?: boolean;
  loaded?: boolean;
  orderLabel?: string;
  homeDir?: string;
  projects: ProjectSummary[];
  sessions: SessionSummary[];
}

interface ComputerWaitingSession {
  computerKey: string;
  session: SessionSummary;
}

type ComputerActiveSession = ComputerWaitingSession;

export interface ComputerSessionTree {
  key: string;
  isLocal: boolean;
  online: boolean;
  loaded: boolean;
  syncing: boolean;
  orderLabel?: string;
  homeDir?: string;
  tree: DesktopSessionTree;
  groups: DesktopProjectGroup[];
  active: SessionSummary[];
  projectCount: number;
  sessionCount: number;
  runningCount: number;
}

interface ComputerSessionTreesResult {
  computers: ComputerSessionTree[];
  waiting: ComputerWaitingSession[];
  activeEntries: ComputerActiveSession[];
  totalProjects: number;
  totalSessions: number;
}

/**
 * Builds the 3-level `电脑 → 项目 → 会话` hierarchy for `scope === "all"` (`所有电脑`).
 */
export function computerSessionTrees(
  inputs: readonly ComputerSessionInput[],
  options?: DesktopSessionTreeOptions,
): ComputerSessionTreesResult {
  const computers: ComputerSessionTree[] = [];
  const waitingTier: ComputerActiveSession[] = [];
  const runningTier: ComputerActiveSession[] = [];

  for (const input of inputs) {
    const isLocal = input.isLocal ?? input.key === DESKTOP_LOCAL;
    const online = Boolean(input.online);
    const loaded = Boolean(input.loaded);
    const compPinnedIds = pinnedIdsForComputer(input.key, options?.pinnedSessionKeys);
    const tree = desktopSessionTree(
      input.projects,
      input.sessions,
      {
        ...options,
        ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
        pinnedSessionIds: compPinnedIds,
      },
    );

    const liveSessions = input.sessions.filter((s) => !s.archived);
    const liveIds = new Set(liveSessions.map((s) => s.id));
    for (const session of liveSessions) {
      if (session.parentId && liveIds.has(session.parentId)) continue;
      const grp = sessionGroup(session);
      if (grp === "waiting") {
        waitingTier.push({ computerKey: input.key, session });
      } else if (grp === "running") {
        runningTier.push({ computerKey: input.key, session });
      }
    }

    const syncing = online && !loaded && tree.groups.length === 0;
    if (tree.groups.length === 0 && !syncing) {
      continue;
    }

    let sessionCount = 0;
    let runningCount = 0;
    for (const group of tree.groups) {
      sessionCount += Math.max(group.sessionCount, group.sessions.length);
      runningCount += group.running;
    }

    computers.push({
      key: input.key,
      isLocal,
      online,
      loaded,
      syncing,
      orderLabel: input.orderLabel,
      homeDir: input.homeDir,
      tree,
      groups: tree.groups,
      active: tree.active,
      projectCount: tree.groups.length,
      sessionCount,
      runningCount,
    });
  }

  computers.sort((a, b) => {
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
    if (a.online !== b.online) return a.online ? -1 : 1;
    const labelA = a.orderLabel ?? a.key;
    const labelB = b.orderLabel ?? b.key;
    return labelA.localeCompare(labelB) || a.key.localeCompare(b.key);
  });

  const compareCrossComputerActive = (a: ComputerActiveSession, b: ComputerActiveSession): number =>
    byRecencyDesc(a.session, b.session) || a.computerKey.localeCompare(b.computerKey);

  waitingTier.sort(compareCrossComputerActive);
  runningTier.sort(compareCrossComputerActive);

  const activeEntries: ComputerActiveSession[] = [
    ...waitingTier,
    ...runningTier,
  ];

  let totalProjects = 0;
  let totalSessions = 0;
  for (const comp of computers) {
    totalProjects += comp.projectCount;
    totalSessions += comp.sessionCount;
  }

  return {
    computers,
    waiting: waitingTier,
    activeEntries,
    totalProjects,
    totalSessions,
  };
}

function normalizeScope(value: unknown): ProjectScope {
  if (value === "all") return "all";
  return "computer";
}

export const projectScopeStore = createStore<{ scope: ProjectScope }>(() => ({
  scope: normalizeScope(readLocal<string>(STORAGE_KEYS.projectScope, "computer")),
}));

subscribeStorageReady(() => {
  projectScopeStore.setState({
    scope: normalizeScope(readLocal<string>(STORAGE_KEYS.projectScope, "computer")),
  });
});

export function setProjectScope(scope: ProjectScope): void {
  saveLocal(STORAGE_KEYS.projectScope, scope);
  projectScopeStore.setState({ scope });
}

export const treeFoldStore = createStore<{ revision: number }>(() => ({
  revision: 0,
}));

subscribeStorageReady(() => {
  treeFoldStore.setState((state) => ({ revision: state.revision + 1 }));
});

export function readTreeFold(
  computerKey: string,
  groupOrKey: string | Pick<ProjectGroup, "key" | "cwd" | "generated">,
): boolean | undefined {
  const stored = readLocal<Record<string, boolean>>(STORAGE_KEYS.treeFolded(computerKey), {});
  const canonical = projectFoldKey(groupOrKey);
  if (typeof stored[canonical] === "boolean") return stored[canonical];
  for (const [rawKey, value] of Object.entries(stored)) {
    if (typeof value === "boolean" && projectFoldKey(rawKey) === canonical) {
      return value;
    }
  }
  return undefined;
}

export function setTreeFold(
  computerKey: string,
  groupOrKey: string | Pick<ProjectGroup, "key" | "cwd" | "generated">,
  collapsed: boolean,
): void {
  const storageKey = STORAGE_KEYS.treeFolded(computerKey);
  const stored = readLocal<Record<string, boolean>>(storageKey, {});
  const canonical = projectFoldKey(groupOrKey);
  const next: Record<string, boolean> = {};
  for (const [rawKey, value] of Object.entries(stored)) {
    if (typeof value === "boolean" && projectFoldKey(rawKey) !== canonical) {
      next[rawKey] = value;
    }
  }
  next[canonical] = collapsed;
  saveLocal(storageKey, next);
  treeFoldStore.setState((state) => ({ revision: state.revision + 1 }));
}
