import type { ProjectSummary, SessionSummary } from "@linkshell/wire";

export interface ProjectGroup extends ProjectSummary {
  key: string;
  /** Codex's automatically created chat workspaces, kept separate from ordinary projects. */
  generated: boolean;
  paths: string[];
  sessions: SessionSummary[];
}

export function projectLocation(cwd: string): { key: string; generated: boolean; name?: string } {
  // Codex creates dated chat directories here. A directory merely named "chat" is still a project.
  const generated = /^(.*[/\\]Documents[/\\]Codex)[/\\]\d{4}-\d{2}-\d{2}[/\\][^/\\]+[/\\]?$/i.exec(cwd);
  return generated ? { key: generated[1]!, generated: true, name: "Codex Chats" } : { key: cwd, generated: false };
}

/**
 * One directory, however it is spelled. Windows names are not case-sensitive and are written with
 * either slash: the same folder reaches a host as `C:\Users\me\shop` from one terminal and as
 * `c:\Users\me\shop` from another (an editor's), and was listed as two projects.
 */
function sameDirectoryKey(key: string): string {
  if (!/^(?:[A-Za-z]:(?:[\\/]|$)|\\\\)/.test(key)) return key;
  return key.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** Stable lookup key for a project or generated chat group across Windows drive-case and slash spellings. */
export function projectDirectoryKey(key: string): string {
  if (key.startsWith("codex-chats:")) return `codex-chats:${sameDirectoryKey(key.slice("codex-chats:".length))}`;
  return sameDirectoryKey(key);
}

/** Whether two working directories are the same folder (a route keeps one spelling, a group another). */
export function sameProjectDirectory(a: string, b: string): boolean {
  return a === b || sameDirectoryKey(a) === sameDirectoryKey(b);
}

function isWithinDirectory(child: string, parent: string): boolean {
  const c = sameDirectoryKey(child).replace(/\/+$/, "");
  const p = sameDirectoryKey(parent).replace(/\/+$/, "");
  if (!c || !p) return false;
  if (c === p) return true;
  return p === "/" ? c.startsWith("/") : c.startsWith(`${p}/`);
}

function baseFolderName(cwd: string): string {
  return cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || cwd;
}

/** Presentation only: session working directories and project actions keep their original paths. */
export function groupProjects(projects: ProjectSummary[], sessions: SessionSummary[] = []): ProjectGroup[] {
  // Authoritative git repository roots reported by the host (longest-first so nested repos stay separate).
  const gitRootByCwd = new Map<string, string>();
  const knownGitRoots = new Map<string, string>();
  for (const project of projects) {
    const root = project.gitRoot?.trim();
    if (!root) continue;
    const location = projectLocation(project.cwd);
    if (location.generated) continue;
    gitRootByCwd.set(sameDirectoryKey(project.cwd), root);
    const rootKey = sameDirectoryKey(root);
    if (!knownGitRoots.has(rootKey)) knownGitRoots.set(rootKey, root);
  }
  const sortedGitRoots = [...knownGitRoots.values()].sort(
    (a, b) => sameDirectoryKey(b).length - sameDirectoryKey(a).length,
  );

  const resolveGitRoot = (cwd: string, explicit?: string): string | undefined => {
    const direct = explicit?.trim() || gitRootByCwd.get(sameDirectoryKey(cwd));
    if (direct) return direct;
    for (const root of sortedGitRoots) {
      if (isWithinDirectory(cwd, root)) return root;
    }
    return undefined;
  };

  const groups = new Map<string, ProjectGroup>();
  const ensure = (project: ProjectSummary) => {
    const location = projectLocation(project.cwd);
    const gitRoot = location.generated ? undefined : resolveGitRoot(project.cwd, project.gitRoot);
    const canonicalCwd = gitRoot ?? location.key;
    const key = location.generated ? `codex-chats:${location.key}` : canonicalCwd;
    // Found by what the directory is; `key` stays the first spelling seen, as routes hold it.
    const found = projectDirectoryKey(key);
    const isExactRoot = !location.generated && sameProjectDirectory(project.cwd, canonicalCwd);
    let group = groups.get(found);
    if (!group) {
      const name = location.generated
        ? (location.name ?? "Codex Chats")
        : isExactRoot && project.name?.trim()
          ? project.name.trim()
          : baseFolderName(canonicalCwd);
      group = {
        ...project,
        key,
        cwd: canonicalCwd,
        name,
        generated: location.generated,
        branch: location.generated ? undefined : project.branch,
        ...(gitRoot ? { gitRoot } : {}),
        paths: [],
        sessions: [],
        sessionCount: 0,
        lastActiveAt: 0,
      };
      groups.set(found, group);
    } else {
      if (isExactRoot && project.name?.trim()) group.name = project.name.trim();
      if (!location.generated && project.branch && (!group.branch || isExactRoot)) group.branch = project.branch;
      if (gitRoot && !group.gitRoot) group.gitRoot = gitRoot;
    }
    if (project.createdAt !== undefined) group.createdAt = Math.min(group.createdAt ?? project.createdAt, project.createdAt);
    if (!group.paths.includes(project.cwd)) {
      group.paths.push(project.cwd);
      group.sessionCount += project.sessionCount;
    }
    group.lastActiveAt = Math.max(group.lastActiveAt, project.lastActiveAt);
    return group;
  };
  for (const project of projects) ensure(project);
  for (const session of sessions) {
    if (session.archived) continue;
    const cwd = session.worktree?.source ?? session.cwd;
    const group = ensure({ cwd, name: baseFolderName(cwd), sessionCount: 0, createdAt: session.createdAt, lastActiveAt: session.updatedAt });
    group.sessions.push(session);
    group.sessionCount = Math.max(group.sessionCount, group.sessions.length);
  }
  for (const group of groups.values()) group.sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
}
