import { parseFileLink, type TimelineItem } from "@linkshell/client-core";
import { parentOfPath } from "../session/session-helpers";

const MAX_FALLBACK_CANDIDATES = 8;
const MAX_EXTERNAL_DIRS = 6;
const MAX_TOOL_TEXT_SCAN_CHARS = 8_192;

const MARKDOWN_LINK_DEST_RE = /\]\((?:<([^>\n]+)>|([^)\s\n]+))/g;
const INLINE_CODE_SPAN_RE = /`([^`\n]{2,260})`/g;
const ABSOLUTE_HOST_PATH_RE =
  /(?:file:\/\/\/[^\s<>)"'`]+|(?:\/(?:Users|Volumes|home|opt|var|tmp|etc|private|mnt|srv|workspace|workspaces)\/[^\s<>)"'`,;]+)|(?:~\/[^\s<>)"'`,;]+)|(?:[A-Za-z]:[\\/][^\s<>)"'`,;]+))/g;

function isAbsoluteHostPath(path: string): boolean {
  return (
    path.startsWith("/") ||
    path === "~" ||
    path.startsWith("~/") ||
    path.startsWith("~\\") ||
    /^[A-Za-z]:[\\/]/.test(path) ||
    path.startsWith("\\\\")
  );
}

function isWindowsPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

function normalizeForCompare(path: string): string {
  const clean = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return isWindowsPath(path) ? clean.toLowerCase() : clean;
}

function isRootDirectory(dir: string): boolean {
  const clean = dir.replace(/\\/g, "/").replace(/\/+$/, "");
  return !clean || clean === "/" || /^[A-Za-z]:$/.test(clean);
}

function joinDirAndRel(dir: string, rel: string): string {
  const parsed = parseFileLink(rel, dir, { allowRelativeWithoutBase: true });
  if (parsed?.path) return parsed.path;
  const sep = dir.includes("\\") ? "\\" : "/";
  const cleanDir = dir.replace(/[\\/]+$/, "");
  const cleanRel = rel.replace(/^[\\/]+/, "");
  return cleanDir ? `${cleanDir}${sep}${cleanRel}` : `${sep}${cleanRel}`;
}

/**
 * Resolves a file viewer path against the session's `cwd` when relative, normalizing
 * `.` / `..` segments cleanly while preserving absolute paths outside the repository.
 */
export function resolveEffectiveFilePath(rawPath: string, cwd?: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (isAbsoluteHostPath(trimmed)) {
    const parsed = parseFileLink(trimmed);
    return parsed?.path ?? trimmed;
  }
  if (cwd) {
    const parsed = parseFileLink(trimmed, cwd, { allowRelativeWithoutBase: true });
    if (parsed?.path) return parsed.path;
  }
  return trimmed;
}

/**
 * Returns the relative path inside `cwd` when `targetPath` is located under `cwd`
 * (e.g. a bare or sibling-repo path that was speculatively joined with `cwd`), or
 * `targetPath` itself when already relative. Returns `null` for absolute paths outside `cwd`.
 */
export function extractRelativeCandidatePath(
  targetPath: string,
  cwd?: string,
): string | null {
  const trimmed = targetPath.trim();
  if (!trimmed) return null;
  if (!isAbsoluteHostPath(trimmed)) {
    return trimmed.replace(/^[\\/]+/, "");
  }
  if (!cwd) return null;
  const normTarget = trimmed.replace(/\\/g, "/");
  const normCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normCwd) return null;
  const cmpTarget = isWindowsPath(trimmed) || isWindowsPath(cwd)
    ? normTarget.toLowerCase()
    : normTarget;
  const cmpCwd = isWindowsPath(trimmed) || isWindowsPath(cwd)
    ? normCwd.toLowerCase()
    : normCwd;
  if (!cmpTarget.startsWith(`${cmpCwd}/`)) return null;
  const rel = normTarget.slice(normCwd.length + 1).replace(/^\/+/, "");
  return rel || null;
}

function stripTrailingPathPunctuation(raw: string): string {
  return raw.replace(/[),.;:!?\]}>。，；！？）】》]+$/, "");
}

function addHintPath(
  raw: string | undefined,
  cwd: string | undefined,
  files: Map<string, string>,
): void {
  if (!raw) return;
  const cleaned = stripTrailingPathPunctuation(raw.trim());
  if (!cleaned) return;
  const parsed = parseFileLink(cleaned, cwd);
  if (!parsed?.path || !isAbsoluteHostPath(parsed.path)) return;
  const key = normalizeForCompare(parsed.path);
  // Delete and re-insert so later (more recent) mentions rank first.
  files.delete(key);
  files.set(key, parsed.path);
}

function scanTextForAbsolutePaths(
  text: string,
  cwd: string | undefined,
  files: Map<string, string>,
): void {
  if (!text) return;

  for (const match of text.matchAll(MARKDOWN_LINK_DEST_RE)) {
    const dest = match[1] ?? match[2];
    if (dest) addHintPath(dest, cwd, files);
  }

  for (const match of text.matchAll(INLINE_CODE_SPAN_RE)) {
    const code = match[1]?.trim();
    if (!code) continue;
    if (
      code.startsWith("/") ||
      code.startsWith("~/") ||
      code.startsWith("file://") ||
      code.startsWith("../") ||
      code.startsWith("..\\") ||
      /^[A-Za-z]:[\\/]/.test(code)
    ) {
      addHintPath(code, cwd, files);
    }
  }

  for (const match of text.matchAll(ABSOLUTE_HOST_PATH_RE)) {
    addHintPath(match[0], cwd, files);
  }
}

function scanToolRawInput(
  rawInput: unknown,
  cwd: string | undefined,
  files: Map<string, string>,
): void {
  if (!rawInput || typeof rawInput !== "object") return;
  const record = rawInput as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath", "target", "cwd"] as const) {
    const val = record[key];
    if (typeof val === "string") addHintPath(val, cwd, files);
  }
  if (typeof record.command === "string") {
    scanTextForAbsolutePaths(record.command.slice(0, MAX_TOOL_TEXT_SCAN_CHARS), cwd, files);
  }
  if (Array.isArray(record.commandActions)) {
    for (const entry of record.commandActions) {
      if (entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).path === "string") {
        addHintPath((entry as Record<string, unknown>).path as string, cwd, files);
      }
    }
  }
}

function isInsideDirectory(candidate: string, dir: string): boolean {
  const c = normalizeForCompare(candidate);
  const d = normalizeForCompare(dir);
  return c === d || c.startsWith(`${d}/`);
}

function deriveExternalRootDirs(
  pathsNewestFirst: readonly string[],
  cwd?: string,
): string[] {
  const cwdParent = cwd ? parentOfPath(cwd) : "";
  const hasCwdParent = Boolean(cwdParent && cwd && cwdParent !== cwd && !isRootDirectory(cwdParent));
  const seen = new Set<string>();
  const dirs: string[] = [];

  const pushDir = (dir: string) => {
    if (!dir || isRootDirectory(dir)) return;
    if (cwd && isInsideDirectory(dir, cwd)) return;
    const key = normalizeForCompare(dir);
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(dir);
  };

  for (const fullPath of pathsNewestFirst) {
    if (dirs.length >= MAX_EXTERNAL_DIRS) break;
    if (cwd && isInsideDirectory(fullPath, cwd)) continue;

    // If `fullPath` is under the same parent folder as `cwd` (sibling repo like `../serverx/...`),
    // add that sibling repo's root directory first so repo-relative paths resolve naturally.
    if (hasCwdParent && isInsideDirectory(fullPath, cwdParent)) {
      const normParent = cwdParent.replace(/\\/g, "/").replace(/\/+$/, "");
      const normFull = fullPath.replace(/\\/g, "/");
      const rest = normFull.slice(normParent.length + 1);
      const firstSeg = rest.split("/")[0];
      if (firstSeg) {
        pushDir(joinDirAndRel(cwdParent, firstSeg));
      }
    }

    // Also include the path's own directory (or itself if it looks like a folder without extension).
    const looksLikeFile = /\/[^/]+\.[a-z0-9]{1,8}$/i.test(fullPath.replace(/\\/g, "/"));
    pushDir(looksLikeFile ? parentOfPath(fullPath) : fullPath);
  }

  return dirs;
}

export interface SessionFileHints {
  /** Deduplicated normalized absolute paths mentioned in the session, newest first. */
  files: string[];
  /** Deduplicated external repo/directory roots discovered outside `cwd`, newest first. */
  externalDirs: string[];
}

/**
 * Extracts absolute host file paths and external directory roots referenced across a
 * session's timeline (Markdown links, inline code, tool locations/diffs/commands, attachments).
 */
export function extractSessionFileHints(
  items: readonly TimelineItem[] | undefined,
  cwd?: string,
): SessionFileHints {
  if (!items || items.length === 0) {
    return { files: [], externalDirs: [] };
  }
  const filesMap = new Map<string, string>();

  const visitItem = (item: TimelineItem, depth: number) => {
    if (item.kind === "agent") {
      scanTextForAbsolutePaths(item.text, cwd, filesMap);
    } else if (item.kind === "user") {
      for (const block of item.blocks) {
        if (block.type === "text") {
          scanTextForAbsolutePaths(block.text, cwd, filesMap);
        } else if (block.type === "resource_link") {
          addHintPath(block.uri, cwd, filesMap);
        } else if (block.type === "resource") {
          addHintPath(block.resource.uri, cwd, filesMap);
        }
      }
    } else if (item.kind === "tool") {
      for (const loc of item.locations ?? []) {
        addHintPath(loc.path, cwd, filesMap);
      }
      scanToolRawInput(item.rawInput, cwd, filesMap);
      for (const entry of item.content) {
        if (entry.type === "diff" || entry.type === "patch") {
          addHintPath(entry.path, cwd, filesMap);
          if (entry.type === "patch" && entry.movePath) {
            addHintPath(entry.movePath, cwd, filesMap);
          }
        } else if (entry.type === "content") {
          if (entry.content.type === "resource_link") {
            addHintPath(entry.content.uri, cwd, filesMap);
          } else if (entry.content.type === "resource") {
            addHintPath(entry.content.resource.uri, cwd, filesMap);
          } else if (entry.content.type === "text") {
            scanTextForAbsolutePaths(
              entry.content.text.slice(0, MAX_TOOL_TEXT_SCAN_CHARS),
              cwd,
              filesMap,
            );
          }
        }
      }
      if (depth === 0 && item.sub?.items?.length) {
        for (const child of item.sub.items) {
          visitItem(child, 1);
        }
      }
    }
  };

  for (const item of items) {
    visitItem(item, 0);
  }

  const files = Array.from(filesMap.values()).reverse();
  const externalDirs = deriveExternalRootDirs(files, cwd);
  return { files, externalDirs };
}

function suffixSegmentMatchCount(candidatePath: string, relPath: string): number {
  const candParts = candidatePath.replace(/\\/g, "/").split("/").filter(Boolean);
  const relParts = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  if (relParts.length === 0 || candParts.length < relParts.length) return 0;
  const caseInsensitive = isWindowsPath(candidatePath);
  for (let i = 1; i <= relParts.length; i += 1) {
    const a = candParts[candParts.length - i]!;
    const b = relParts[relParts.length - i]!;
    if (caseInsensitive ? a.toLowerCase() !== b.toLowerCase() : a !== b) {
      return 0;
    }
  }
  return relParts.length;
}

/**
 * Produces an ordered, bounded list of out-of-repo fallback candidates when reading a path
 * speculatively resolved under `cwd` returns `not_found`:
 * 1. Exact trailing path-segment matches from absolute paths already mentioned in the session
 * 2. Sibling repo / parent-directory resolution (`parentOfPath(cwd) + "/" + relPath`)
 * 3. External directory roots mentioned elsewhere in the session (`extDir + "/" + relPath`)
 */
export function buildOutOfRepoFallbackCandidates(
  effectivePath: string,
  cwd: string | undefined,
  items: readonly TimelineItem[] | undefined,
): string[] {
  const relPath = extractRelativeCandidatePath(effectivePath, cwd);
  if (!relPath) return [];

  const requestedKey = normalizeForCompare(effectivePath);
  const seen = new Set<string>([requestedKey]);
  const out: string[] = [];

  const pushCandidate = (candidate: string) => {
    if (!candidate || out.length >= MAX_FALLBACK_CANDIDATES) return;
    const key = normalizeForCompare(candidate);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(candidate);
  };

  const hints = extractSessionFileHints(items, cwd);

  // 1. Exact path-segment suffix matches against paths already mentioned in this session
  const scoredMatches: Array<{ path: string; segments: number; order: number }> = [];
  hints.files.forEach((candidate, order) => {
    const segments = suffixSegmentMatchCount(candidate, relPath);
    if (segments > 0) {
      scoredMatches.push({ path: candidate, segments, order });
    }
  });
  scoredMatches.sort((a, b) => b.segments - a.segments || a.order - b.order);
  for (const match of scoredMatches) {
    pushCandidate(match.path);
  }

  // 2. Sibling repo / parent directory resolution for multi-segment sibling paths
  // (e.g. `serverx/models/foo.py`, `expo-react-native-mc/docs/sdk.md`). Bare filenames
  // without a directory prefix skip this probe so in-repo `fs.projectFiles` fallback stays instant.
  if (cwd && relPath.includes("/")) {
    const cwdParent = parentOfPath(cwd);
    if (cwdParent && cwdParent !== cwd && !isRootDirectory(cwdParent)) {
      pushCandidate(joinDirAndRel(cwdParent, relPath));
    }
  }

  // 3. External repo/artifact roots mentioned in the session
  for (const extDir of hints.externalDirs) {
    pushCandidate(joinDirAndRel(extDir, relPath));
  }

  return out;
}
