import { projectLocation } from "@linkshell/client-core";
import type { SessionSummary, TerminalInfo } from "@linkshell/wire";
import { baseName } from "@/lib/format";

export type HomeSortMode = "project" | "recent";

export function normalizeHomeSortMode(value: unknown): HomeSortMode {
  return value === "project" ? "project" : "recent";
}

export type HomeProjectEntry =
  | { kind: "session"; session: SessionSummary; at: number }
  | { kind: "terminal"; terminal: TerminalInfo; at: number };

export interface HomeProjectGroup {
  key: string;
  name: string;
  cwd: string;
  generated: boolean;
  entries: HomeProjectEntry[];
  lastActiveAt: number;
  hasPinned: boolean;
  runningCount: number;
  errorCount: number;
}

function normalizePathKey(raw: string): string {
  const trimmed = raw.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "/";
  const normalized = trimmed.replace(/\\/g, "/");
  return /^[A-Za-z]:/.test(normalized) ? normalized.toLowerCase() : normalized;
}

export function projectGroupKeyForCwd(cwd: string): { key: string; name: string; cwd: string; generated: boolean } {
  const location = projectLocation(cwd);
  if (location.generated) {
    return {
      key: `codex-chats:${normalizePathKey(location.key)}`,
      name: location.name ?? "Codex Chats",
      cwd: location.key,
      generated: true,
    };
  }
  const key = normalizePathKey(cwd);
  return {
    key,
    name: baseName(cwd) || cwd,
    cwd,
    generated: false,
  };
}

/**
 * Groups sessions (and optionally terminals) by their source project directory
 * for the "By Project" home list mode, ordering pinned projects/sessions first
 * and then by most recent activity descending.
 */
export function buildHomeProjectGroups(
  sessions: readonly SessionSummary[],
  terminals: readonly TerminalInfo[],
  pinnedIds: ReadonlySet<string>,
): HomeProjectGroup[] {
  const byKey = new Map<string, HomeProjectGroup>();

  const ensureGroup = (rawCwd: string): HomeProjectGroup => {
    const info = projectGroupKeyForCwd(rawCwd);
    let group = byKey.get(info.key);
    if (!group) {
      group = {
        key: info.key,
        name: info.name,
        cwd: info.cwd,
        generated: info.generated,
        entries: [],
        lastActiveAt: 0,
        hasPinned: false,
        runningCount: 0,
        errorCount: 0,
      };
      byKey.set(info.key, group);
    }
    return group;
  };

  for (const session of sessions) {
    const sourceCwd = session.worktree?.source ?? session.cwd;
    const group = ensureGroup(sourceCwd);
    const at = session.updatedAt ?? session.createdAt;
    group.entries.push({ kind: "session", session, at });
    group.lastActiveAt = Math.max(group.lastActiveAt, at);
    if (pinnedIds.has(session.id)) group.hasPinned = true;
    if (session.state === "running") group.runningCount += 1;
    if (session.state === "error") group.errorCount += 1;
  }

  for (const terminal of terminals) {
    const group = ensureGroup(terminal.cwd);
    const at = terminal.activeAt;
    group.entries.push({ kind: "terminal", terminal, at });
    group.lastActiveAt = Math.max(group.lastActiveAt, at);
  }

  const groups = [...byKey.values()];
  for (const group of groups) {
    group.entries.sort((a, b) => {
      const aPinned = a.kind === "session" && pinnedIds.has(a.session.id);
      const bPinned = b.kind === "session" && pinnedIds.has(b.session.id);
      if (aPinned !== bPinned) return aPinned ? -1 : 1;
      return b.at - a.at;
    });
  }

  groups.sort(
    (a, b) =>
      Number(b.hasPinned) - Number(a.hasPinned) ||
      b.lastActiveAt - a.lastActiveAt ||
      a.name.localeCompare(b.name),
  );

  return groups;
}
