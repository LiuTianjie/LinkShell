import { describe, expect, it } from "vitest";
import type { ProjectSummary, SessionSummary } from "@linkshell/wire";
import {
  computerSessionTrees,
  consolidateProjectRoot,
  crossComputerProjects,
  desktopSessionTree,
  recentSessionEntries,
  resolvePinnedSidebarEntries,
  sessionFamilies,
  sortComputerSessionsByRecentActivity,
  sortSessionsByRecentActivity,
} from "../session-tree";
import {
  isSessionPinned,
  normalizeSidebarSortMode,
  pinnedSessionKey,
  pinnedSessionsStore,
  readPinnedSessions,
  readSidebarSortMode,
  setSessionPinned,
  setSidebarSortMode,
  sidebarSortStore,
  togglePinnedSession,
} from "../session-preferences";
import { resetDesktopStorageForTests } from "../storage";

function makeProject(
  cwd: string,
  overrides: Partial<ProjectSummary> = {},
): ProjectSummary {
  const clean = cwd.replace(/[\\/]+$/, "");
  const createdAt = overrides.createdAt ?? 1_700_000_000_000;
  const lastActiveAt = overrides.lastActiveAt ?? createdAt;
  return {
    cwd,
    name: clean.split(/[\\/]/).at(-1) || cwd,
    createdAt,
    lastActiveAt,
    sessionCount: 1,
    ...overrides,
  };
}

function makeSession(
  id: string,
  cwd: string,
  createdAt: number,
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    nativeId: id,
    agent: "claude",
    cwd,
    state: "idle",
    pendingPermissions: 0,
    createdAt,
    updatedAt: createdAt,
    lastSeq: 1,
    archived: false,
    ...overrides,
  };
}

describe("consolidateProjectRoot & desktopSessionTree smart root consolidation", () => {
  it("consolidates teachvideo/runs/20261112-.../01..11, .agents, .worktrees, and dated/shard leaves into 1 teachvideo project while keeping SessionSummary.cwd untouched", () => {
    const shards = Array.from({ length: 11 }, (_, idx) => {
      const shard = String(idx + 1).padStart(2, "0");
      return `/Users/turning4th/teachvideo/runs/20261112-basic-inequality-claude/${shard}`;
    });

    const projects: ProjectSummary[] = [
      ...shards.map((cwd, idx) =>
        makeProject(cwd, {
          createdAt: 1_700_000_000_000 + idx * 1_000,
          sessionCount: idx < 4 ? 0 : 1, // First 4 had unloaded/zero live sessions in screenshot
        }),
      ),
      makeProject("/Users/turning4th/teachvideo/.agents/skills", {
        sessionCount: 2,
      }),
      makeProject("/Users/turning4th/teachvideo/.worktrees/parallel-fix", {
        sessionCount: 1,
      }),
      makeProject("/Users/turning4th/teachvideo/20261113_trig_bench/shard-03", {
        sessionCount: 1,
      }),
      makeProject("/Users/turning4th/teachvideo/packages/renderer", {
        sessionCount: 1,
      }),
    ];

    const liveSessions: SessionSummary[] = [
      makeSession(
        "sess-shard-01",
        "/Users/turning4th/teachvideo/runs/20261112-basic-inequality-claude/01",
        1_700_000_050_000,
      ),
      makeSession(
        "sess-shard-11",
        "/Users/turning4th/teachvideo/runs/20261112-basic-inequality-claude/11",
        1_700_000_090_000,
      ),
    ];

    const tree = desktopSessionTree(projects, liveSessions);

    expect(tree.groups).toHaveLength(1);
    const group = tree.groups[0]!;
    expect(group.cwd).toBe("/Users/turning4th/teachvideo");
    expect(group.name).toBe("teachvideo");
    // 7 shards with count 1 + .agents (2) + .worktrees (1) + dated shard (1) + packages/renderer (1) = 12
    expect(group.sessionCount).toBe(12);
    expect(group.sessions).toHaveLength(2);
    // Sacred invariant: SessionSummary.cwd MUST stay untouched!
    expect(group.sessions.map((s) => s.cwd)).toEqual([
      "/Users/turning4th/teachvideo/runs/20261112-basic-inequality-claude/11",
      "/Users/turning4th/teachvideo/runs/20261112-basic-inequality-claude/01",
    ]);

    // Cross-computer view also consolidates into 1 teachvideo entry
    const cross = crossComputerProjects([
      { key: "desktop:local", projects, sessions: liveSessions },
    ]);
    expect(cross).toHaveLength(1);
    expect(cross[0]!.name).toBe("teachvideo");
  });

  it("keeps sibling repos under workspace container folders separate (~/Projects/alpha vs ~/Projects/beta, ~/Documents/GitHub/*, Windows C:\\Users\\u\\repos\\*)", () => {
    const projects: ProjectSummary[] = [
      makeProject("/Users/turning4th/Projects/alpha", { createdAt: 3_000 }),
      makeProject("/Users/turning4th/Projects/alpha/runs/01", { createdAt: 3_100 }),
      makeProject("/Users/turning4th/Projects/beta", { createdAt: 2_000 }),
      makeProject("/Users/turning4th/Documents/GitHub/repo-one", { createdAt: 1_500 }),
      makeProject("/Users/turning4th/Documents/GitHub/repo-two", { createdAt: 1_000 }),
    ];

    const tree = desktopSessionTree(projects, []);
    expect(tree.groups.map((g) => g.cwd)).toEqual([
      "/Users/turning4th/Projects/alpha",
      "/Users/turning4th/Projects/beta",
      "/Users/turning4th/Documents/GitHub/repo-one",
      "/Users/turning4th/Documents/GitHub/repo-two",
    ]);
    expect(tree.groups[0]!.sessionCount).toBe(2);

    const winAlpha = consolidateProjectRoot(
      "C:\\Users\\Alice\\Projects\\alpha\\runs\\20261114-eval\\02",
    );
    const winBeta = consolidateProjectRoot("C:\\Users\\Alice\\Projects\\beta");
    expect(winAlpha.cwd).toBe("C:\\Users\\Alice\\Projects\\alpha");
    expect(winAlpha.name).toBe("alpha");
    expect(winBeta.cwd).toBe("C:\\Users\\Alice\\Projects\\beta");
    expect(winBeta.name).toBe("beta");
  });

  it("never lets sessions in $HOME, /, /tmp, or workspace container folders swallow child repositories", () => {
    const projects: ProjectSummary[] = [
      makeProject("/Users/turning4th", { createdAt: 4_000, sessionCount: 1 }),
      makeProject("/Users/turning4th/Projects", { createdAt: 3_500, sessionCount: 1 }),
      makeProject("/Users/turning4th/claude-remote", { createdAt: 3_000, sessionCount: 5 }),
      makeProject("/Users/turning4th/teachvideo", { createdAt: 2_000, sessionCount: 3 }),
      makeProject("/tmp", { createdAt: 1_500, sessionCount: 1 }),
      makeProject("/tmp/scratch-repo", { createdAt: 1_000, sessionCount: 2 }),
    ];
    const sessions: SessionSummary[] = [
      makeSession("home-sess", "/Users/turning4th", 4_000),
      makeSession("claude-sess", "/Users/turning4th/claude-remote", 3_000),
    ];

    const tree = desktopSessionTree(projects, sessions);
    expect(tree.groups.map((g) => g.cwd)).toEqual([
      "/Users/turning4th",
      "/Users/turning4th/Projects",
      "/Users/turning4th/claude-remote",
      "/Users/turning4th/teachvideo",
      "/tmp",
      "/tmp/scratch-repo",
    ]);
  });

  it("applies Rule B (explicit ancestor root rollup) and Rule C (accurate unloaded session counts & dropping 0-session ghost groups)", () => {
    const projects: ProjectSummary[] = [
      makeProject("/Users/turning4th/claude-remote", {
        createdAt: 5_000,
        sessionCount: 8,
        branch: "main",
      }),
      makeProject("/Users/turning4th/claude-remote/apps/desktop-ui", {
        createdAt: 5_200,
        sessionCount: 3,
        branch: "feat/sub",
      }),
      // Ghost directory with 0 sessions and no live sessions -> MUST be dropped!
      makeProject("/Users/turning4th/empty-ghost-dir", {
        createdAt: 9_000,
        sessionCount: 0,
      }),
      makeProject("/Users/turning4th/teachvideo/runs/20261112-ghost/04", {
        createdAt: 8_000,
        sessionCount: 0,
      }),
    ];

    const tree = desktopSessionTree(projects, []);
    expect(tree.groups).toHaveLength(1);
    expect(tree.groups[0]!.cwd).toBe("/Users/turning4th/claude-remote");
    expect(tree.groups[0]!.branch).toBe("main");
    expect(tree.groups[0]!.sessionCount).toBe(11);
  });

  it("keeps Windows projects apart and whole: OneDrive, Visual Studio's source\\repos, another drive", () => {
    const groupsOf = (...cwds: string[]) => {
      const tree = desktopSessionTree([], cwds.map((cwd, index) => makeSession(`s${index}`, cwd, 1_000 + index)));
      return Object.fromEntries(tree.groups.map((group) => [group.cwd, group.sessions.map((session) => session.cwd).sort()]));
    };
    // One session in a run folder used to make "OneDrive" the project of everything in it.
    expect(groupsOf(
      "C:\\Users\\me\\OneDrive\\Desktop\\projA",
      "C:\\Users\\me\\OneDrive\\Desktop\\projB",
      "C:\\Users\\me\\OneDrive\\Desktop\\projA\\output\\x",
    )).toEqual({
      "C:\\Users\\me\\OneDrive\\Desktop\\projA": ["C:\\Users\\me\\OneDrive\\Desktop\\projA", "C:\\Users\\me\\OneDrive\\Desktop\\projA\\output\\x"],
      "C:\\Users\\me\\OneDrive\\Desktop\\projB": ["C:\\Users\\me\\OneDrive\\Desktop\\projB"],
    });
    // And "repos" the project of every Visual Studio solution.
    expect(Object.keys(groupsOf(
      "C:\\Users\\me\\source\\repos\\A",
      "C:\\Users\\me\\source\\repos\\B",
      "C:\\Users\\me\\source\\repos\\A\\logs",
      "C:\\Users\\me\\source\\repos",
    )).sort()).toEqual(["C:\\Users\\me\\source\\repos", "C:\\Users\\me\\source\\repos\\A", "C:\\Users\\me\\source\\repos\\B"]);
    // Off the home directory a project's subfolders were each a project of their own.
    expect(groupsOf("D:\\code\\shop", "D:\\code\\shop\\web", "d:\\code\\shop\\server\\api", "D:\\code\\other")).toEqual({
      "D:\\code\\shop": ["D:\\code\\shop", "D:\\code\\shop\\web", "d:\\code\\shop\\server\\api"],
      "D:\\code\\other": ["D:\\code\\other"],
    });
    // A drive, and a folder on it named for holding projects, take nothing below them.
    expect(Object.keys(groupsOf("D:\\", "D:\\code", "D:\\code\\shop", "D:\\tool\\tmp\\1")).sort()).toEqual(["D:\\", "D:\\code", "D:\\code\\shop", "D:\\tool"]);
  });

  it("goes by where the run folder is, not by a depth below the home directory", () => {
    const tree = desktopSessionTree([], [
      makeSession("a", "/Users/me/code/org/repoA", 1_000),
      makeSession("b", "/Users/me/code/org/repoB", 1_001),
      makeSession("c", "/Users/me/code/org/repoA/.claude/worktrees/x", 1_002),
    ]);
    expect(tree.groups.map((group) => group.cwd).sort()).toEqual(["/Users/me/code/org/repoA", "/Users/me/code/org/repoB"]);
  });

  it("preserves Codex generated chat grouping (Documents/Codex/YYYY-MM-DD/<id> -> Codex Chats)", () => {
    const projects: ProjectSummary[] = [
      makeProject("/Users/turning4th/Documents/Codex/2026-11-12/chat-a", {
        createdAt: 2_000,
        sessionCount: 1,
      }),
      makeProject("/Users/turning4th/Documents/Codex/2026-11-14/chat-b", {
        createdAt: 3_000,
        sessionCount: 2,
      }),
      makeProject("/Users/turning4th/claude-remote", {
        createdAt: 1_000,
        sessionCount: 4,
      }),
    ];

    const tree = desktopSessionTree(projects, []);
    expect(tree.groups).toHaveLength(2);
    const codexGroup = tree.groups.find((g) => g.generated);
    expect(codexGroup).toBeDefined();
    expect(codexGroup!.name).toBe("Codex Chats");
    expect(codexGroup!.cwd).toBe("/Users/turning4th/Documents/Codex");
    expect(codexGroup!.sessionCount).toBe(3);
  });

  it("groups scope='all' into 电脑 → 项目 → 会话 via computerSessionTrees (local first -> online remotes -> offline with cached groups, syncing placeholders, and cross-computer waiting)", () => {
    const result = computerSessionTrees([
      {
        key: "wss://gateway.itool.tech#offline-win",
        online: false,
        loaded: true,
        orderLabel: "Win Workstation",
        projects: [
          makeProject("C:\\Users\\Alice\\Projects\\engine\\runs\\20261114-bench\\01", {
            createdAt: 2_000,
            sessionCount: 2,
          }),
        ],
        sessions: [
          makeSession(
            "win-s1",
            "C:\\Users\\Alice\\Projects\\engine\\runs\\20261114-bench\\01",
            2_500,
            { state: "waiting" },
          ),
        ],
      },
      {
        key: "wss://gateway.itool.tech#offline-empty",
        online: false,
        loaded: false,
        orderLabel: "Empty Offline Box",
        projects: [],
        sessions: [],
      },
      {
        key: "wss://gateway.itool.tech#online-syncing",
        online: true,
        loaded: false,
        orderLabel: "Air3",
        projects: [],
        sessions: [],
      },
      {
        key: "wss://gateway.itool.tech#online-loaded-empty",
        online: true,
        loaded: true,
        orderLabel: "Empty Online Box",
        projects: [
          makeProject("/Users/dev/ghost", { sessionCount: 0 }),
        ],
        sessions: [],
      },
      {
        key: "wss://gateway.itool.tech#chengdu-mini",
        online: true,
        loaded: true,
        orderLabel: "成都-mini",
        projects: [
          makeProject("/Users/mini/teachvideo/runs/20261112-eval/01", {
            createdAt: 4_000,
            sessionCount: 1,
          }),
          makeProject("/Users/mini/teachvideo/runs/20261112-eval/02", {
            createdAt: 4_100,
            sessionCount: 1,
          }),
          makeProject("/Users/mini/claude-remote", {
            createdAt: 5_000,
            sessionCount: 3,
          }),
        ],
        sessions: [
          makeSession("mini-s-old", "/Users/mini/claude-remote", 5_100),
          makeSession("mini-s-new", "/Users/mini/claude-remote", 5_900, {
            state: "waiting",
          }),
        ],
      },
      {
        key: "desktop:local",
        online: true,
        loaded: true,
        orderLabel: "这台 Mac",
        projects: [
          makeProject("/Users/turning4th/claude-remote", {
            createdAt: 6_000,
            sessionCount: 4,
          }),
        ],
        sessions: [
          makeSession("local-wait", "/Users/turning4th/claude-remote", 5_500, {
            state: "waiting",
          }),
          makeSession("local-run", "/Users/turning4th/claude-remote", 6_200, {
            state: "running",
          }),
        ],
      },
    ]);

    // 1. Computer order: desktop:local first -> online sorted by orderLabel ("Air3", "成都-mini") -> offline with groups ("Win Workstation")
    // Offline empty & online loaded with 0 non-ghost groups are excluded!
    expect(result.computers.map((c) => c.key)).toEqual([
      "desktop:local",
      "wss://gateway.itool.tech#online-syncing",
      "wss://gateway.itool.tech#chengdu-mini",
      "wss://gateway.itool.tech#offline-win",
    ]);

    // 2. Online computer still syncing metadata has `syncing: true` and 0 groups initially
    const air3 = result.computers[1]!;
    expect(air3.syncing).toBe(true);
    expect(air3.groups).toHaveLength(0);

    // 3. Projects consolidated per computer and ordered by createdAt desc; sessions ordered by createdAt desc
    const mini = result.computers[2]!;
    expect(mini.syncing).toBe(false);
    expect(mini.groups.map((g) => g.name)).toEqual(["claude-remote", "teachvideo"]);
    expect(mini.groups[0]!.sessions.map((s) => s.id)).toEqual([
      "mini-s-new",
      "mini-s-old",
    ]);
    expect(mini.groups[1]!.cwd).toBe("/Users/mini/teachvideo");
    expect(mini.groups[1]!.sessionCount).toBe(2);
    expect(mini.sessionCount).toBe(5);

    // 4. Windows offline computer consolidates shards cleanly too
    const win = result.computers[3]!;
    expect(win.groups).toHaveLength(1);
    expect(win.groups[0]!.cwd).toBe("C:\\Users\\Alice\\Projects\\engine");
    expect(win.groups[0]!.name).toBe("engine");

    // 5. Totals and cross-computer `waiting` (`待你处理`) sorted by session.createdAt desc
    expect(result.totalProjects).toBe(4); // local(1) + air3(0) + mini(2) + win(1)
    expect(result.totalSessions).toBe(11); // local(4) + air3(0) + mini(5) + win(2)
    expect(result.waiting.map((w) => [w.computerKey, w.session.id])).toEqual([
      ["wss://gateway.itool.tech#chengdu-mini", "mini-s-new"],
      ["desktop:local", "local-wait"],
      ["wss://gateway.itool.tech#offline-win", "win-s1"],
    ]);
    // Cross-computer `activeEntries` ONLY contains waiting + running (never idle `mini-s-old`).
    expect(result.activeEntries.map((entry) => entry.session.id)).toEqual([
      "mini-s-new",
      "local-wait",
      "win-s1",
      "local-run",
    ]);

    // 6. Live streaming token deltas within the same 1-minute bucket NEVER reorder computers, projects, or sessions
    const afterStream = computerSessionTrees([
      {
        key: "wss://gateway.itool.tech#chengdu-mini",
        online: true,
        loaded: true,
        orderLabel: "成都-mini",
        projects: [
          makeProject("/Users/mini/claude-remote", {
            createdAt: 60_000,
            lastActiveAt: 69_999,
            sessionCount: 3,
          }),
        ],
        sessions: [
          makeSession("mini-s-old", "/Users/mini/claude-remote", 60_500, {
            state: "running",
            updatedAt: 69_999,
          }),
          makeSession("mini-s-new", "/Users/mini/claude-remote", 61_000, {
            updatedAt: 62_000,
          }),
        ],
      },
      {
        key: "desktop:local",
        online: true,
        loaded: true,
        orderLabel: "这台 Mac",
        projects: [
          makeProject("/Users/turning4th/claude-remote", {
            createdAt: 6_000,
            sessionCount: 4,
          }),
        ],
        sessions: [],
      },
    ]);
    expect(afterStream.computers.map((c) => c.key)).toEqual([
      "desktop:local",
      "wss://gateway.itool.tech#chengdu-mini",
    ]);
    expect(afterStream.computers[1]!.groups[0]!.sessions.map((s) => s.id)).toEqual([
      "mini-s-new",
      "mini-s-old",
    ]);
  });

  it("never lets non-standard $HOME directories swallow child projects when homeDir is provided", () => {
    const projects: ProjectSummary[] = [
      makeProject("/data/firowang", { createdAt: 4_000, sessionCount: 2 }),
      makeProject("/data/firowang/pubgm_all", { createdAt: 3_500, sessionCount: 5 }),
      makeProject("/data/firowang/pubgm_all/server", { createdAt: 3_400, sessionCount: 2 }),
      makeProject("/data/firowang/pubgm_all/runs/20261216-eval/01", { createdAt: 3_300, sessionCount: 1 }),
      makeProject("/data/firowang/projects", { createdAt: 3_200, sessionCount: 1 }),
      makeProject("/data/firowang/projects/alpha", { createdAt: 3_100, sessionCount: 3 }),
    ];
    const sessions: SessionSummary[] = [
      makeSession("home-s1", "/data/firowang", 4_000),
      makeSession("pubgm-s1", "/data/firowang/pubgm_all", 3_500),
      makeSession("pubgm-sub", "/data/firowang/pubgm_all/server", 3_400),
      makeSession("alpha-s1", "/data/firowang/projects/alpha", 3_100),
    ];

    const tree = desktopSessionTree(projects, sessions, { homeDir: "/data/firowang" });
    expect(tree.groups.map((g) => g.cwd)).toEqual([
      "/data/firowang",
      "/data/firowang/pubgm_all",
      "/data/firowang/projects",
      "/data/firowang/projects/alpha",
    ]);
    const pubgm = tree.groups.find((g) => g.cwd === "/data/firowang/pubgm_all")!;
    expect(pubgm.sessionCount).toBe(8);
    expect(pubgm.sessions.map((s) => s.id)).toEqual(["pubgm-s1", "pubgm-sub"]);

    // Also works per-computer in scope='all'
    const multi = computerSessionTrees([
      {
        key: "wss://gateway.itool.tech#linux-vm",
        online: true,
        loaded: true,
        orderLabel: "VM-96-115",
        homeDir: "/data/firowang",
        projects,
        sessions,
      },
    ]);
    expect(multi.computers[0]!.groups.map((g) => g.cwd)).toEqual([
      "/data/firowang",
      "/data/firowang/pubgm_all",
      "/data/firowang/projects",
      "/data/firowang/projects/alpha",
    ]);
  });

  it("recognizes mounted Linux home paths like /data/home/<user> and /var/home/<user> even without homeDir", () => {
    const projects: ProjectSummary[] = [
      makeProject("/data/home/firowang", { createdAt: 5_000, sessionCount: 1 }),
      makeProject("/data/home/firowang/pubgm_all", { createdAt: 4_500, sessionCount: 4 }),
      makeProject("/data/home/firowang/pubgm_all/tools", { createdAt: 4_400, sessionCount: 1 }),
      makeProject("/var/home/alice", { createdAt: 3_000, sessionCount: 1 }),
      makeProject("/var/home/alice/app", { createdAt: 2_500, sessionCount: 2 }),
    ];

    const tree = desktopSessionTree(projects, []);
    expect(tree.groups.map((g) => g.cwd)).toEqual([
      "/data/home/firowang",
      "/data/home/firowang/pubgm_all",
      "/var/home/alice",
      "/var/home/alice/app",
    ]);
    expect(tree.groups[1]!.sessionCount).toBe(5);
  });

  it("never lets external volume containers (/Volumes/Data/project, /Volumes/Data/app) or non-git parent folders swallow child projects", () => {
    // Matches the exact mobile vs desktop mismatch: sessions directly in /Volumes/Data/project and /Volumes/Data/app,
    // plus sibling repos beneath them (both with and without gitRoot from older/offline hosts).
    const legacyProjects: ProjectSummary[] = [
      makeProject("/Volumes/Data/project", { createdAt: 1_000, sessionCount: 9 }),
      makeProject("/Volumes/Data/project/Glance", { createdAt: 5_000, sessionCount: 682, branch: "main" }),
      makeProject("/Volumes/Data/project/Quail", { createdAt: 4_000, sessionCount: 47, branch: "main" }),
      makeProject("/Volumes/Data/project/ai-passport", { createdAt: 2_000, sessionCount: 2 }),
      makeProject("/Volumes/Data/app", { createdAt: 1_500, sessionCount: 8 }),
      makeProject("/Volumes/Data/app/Loupe", { createdAt: 3_500, sessionCount: 4, branch: "main" }),
      makeProject("/Volumes/Data/app/PhDato", { createdAt: 3_000, sessionCount: 2 }),
      // Even under a custom non-git workspace name, a non-git parent must not swallow a git child.
      makeProject("/Volumes/Data/custom-space", { createdAt: 1_200, sessionCount: 1 }),
      makeProject("/Volumes/Data/custom-space/my-repo", { createdAt: 2_500, sessionCount: 3, branch: "dev" }),
    ];

    const legacyTree = desktopSessionTree(legacyProjects, []);
    expect(legacyTree.groups.map((g) => g.name)).toEqual([
      "Glance",
      "Quail",
      "Loupe",
      "PhDato",
      "my-repo",
      "ai-passport",
      "app",
      "custom-space",
      "project",
    ]);
    expect(legacyTree.groups.find((g) => g.name === "project")!.sessionCount).toBe(9);
    expect(legacyTree.groups.find((g) => g.name === "app")!.sessionCount).toBe(8);

    // With host-reported gitRoot, subfolders consolidate into their repo root while sibling repos stay separate.
    const gitProjects: ProjectSummary[] = [
      makeProject("/Volumes/Data/project", { createdAt: 1_000, sessionCount: 9 }),
      makeProject("/Volumes/Data/project/Glance", {
        createdAt: 5_000,
        sessionCount: 680,
        branch: "main",
        gitRoot: "/Volumes/Data/project/Glance",
      }),
      makeProject("/Volumes/Data/project/Glance/apps/ios", {
        createdAt: 5_100,
        sessionCount: 2,
        branch: "main",
        gitRoot: "/Volumes/Data/project/Glance",
      }),
      makeProject("/Volumes/Data/project/Quail", {
        createdAt: 4_000,
        sessionCount: 47,
        branch: "main",
        gitRoot: "/Volumes/Data/project/Quail",
      }),
    ];
    const gitTree = desktopSessionTree(gitProjects, []);
    expect(gitTree.groups.map((g) => g.name)).toEqual(["Glance", "Quail", "project"]);
    expect(gitTree.groups[0]!.sessionCount).toBe(682);
  });
});

describe("sidebar sort modes (by project vs by recent activity) & persistence", () => {
  it("sorts non-archived sessions by recent activity descending, excludes subagent children, keeps forks visible, and buckets running streams per minute", () => {
    const sessions: SessionSummary[] = [
      makeSession("older", "/Users/dev/alpha", 120_000, { updatedAt: 120_000 }),
      makeSession("archived-newest", "/Users/dev/alpha", 999_000, {
        updatedAt: 999_000,
        archived: true,
      }),
      makeSession("newer-beta", "/Users/dev/beta", 180_000, { updatedAt: 240_000 }),
      makeSession("subagent-child", "/Users/dev/beta", 250_000, {
        updatedAt: 250_000,
        parentId: "newer-beta",
      }),
      makeSession("fork-recent", "/Users/dev/alpha", 200_000, {
        updatedAt: 300_000,
        forkedFrom: "older",
      }),
      // Running session inside the same 60s bucket [240_000..299_999] stays stable behind an idle session at 245_000
      makeSession("running-stream", "/Users/dev/gamma", 240_500, {
        state: "running",
        updatedAt: 295_000,
      }),
      makeSession("idle-at-245k", "/Users/dev/gamma", 245_000, {
        updatedAt: 245_000,
      }),
    ];

    const sorted = sortSessionsByRecentActivity(sessions);
    // `running-stream` (updatedAt 295k -> 240k bucket) stays behind `idle-at-245k` (245k),
    // and breaks its 240k tie with `newer-beta` via createdAt (240.5k > 180k).
    expect(sorted.map((s) => s.id)).toEqual([
      "fork-recent",
      "idle-at-245k",
      "running-stream",
      "newer-beta",
      "older",
    ]);
  });

  it("pairs flat recent entries with consolidated smart project names without mutating session.cwd", () => {
    const projects: ProjectSummary[] = [
      makeProject("/Users/turning4th/teachvideo/runs/20261112-eval/01", {
        createdAt: 10_000,
        sessionCount: 1,
      }),
      makeProject("/Users/turning4th/claude-remote", {
        createdAt: 20_000,
        sessionCount: 2,
      }),
    ];
    const sessions: SessionSummary[] = [
      makeSession(
        "shard-s1",
        "/Users/turning4th/teachvideo/runs/20261112-eval/01",
        30_000,
        { updatedAt: 50_000 },
      ),
      makeSession("repo-s1", "/Users/turning4th/claude-remote", 20_000, {
        updatedAt: 40_000,
      }),
      makeSession(
        "codex-s1",
        "/Users/turning4th/Documents/Codex/2026-11-14/chat-b",
        25_000,
        { updatedAt: 45_000 },
      ),
    ];

    const entries = recentSessionEntries("desktop:local", projects, sessions);
    expect(entries.map((e) => [e.session.id, e.projectName, e.session.cwd])).toEqual([
      [
        "shard-s1",
        "teachvideo",
        "/Users/turning4th/teachvideo/runs/20261112-eval/01",
      ],
      [
        "codex-s1",
        "Codex Chats",
        "/Users/turning4th/Documents/Codex/2026-11-14/chat-b",
      ],
      ["repo-s1", "claude-remote", "/Users/turning4th/claude-remote"],
    ]);
  });

  it("flattens and sorts sessions across multiple computers by recent activity descending", () => {
    const entries = sortComputerSessionsByRecentActivity([
      {
        key: "desktop:local",
        isLocal: true,
        online: true,
        loaded: true,
        projects: [makeProject("/Users/me/alpha", { createdAt: 10_000 })],
        sessions: [
          makeSession("local-old", "/Users/me/alpha", 10_000, { updatedAt: 15_000 }),
          makeSession("local-new", "/Users/me/alpha", 20_000, { updatedAt: 50_000 }),
        ],
      },
      {
        key: "wss://gateway.itool.tech#linux-vm",
        online: true,
        loaded: true,
        homeDir: "/data/firowang",
        projects: [makeProject("/data/firowang/pubgm_all", { createdAt: 12_000 })],
        sessions: [
          makeSession("vm-mid", "/data/firowang/pubgm_all/server", 30_000, {
            updatedAt: 35_000,
          }),
          makeSession("vm-archived", "/data/firowang/pubgm_all", 90_000, {
            updatedAt: 95_000,
            archived: true,
          }),
        ],
      },
    ]);

    expect(
      entries.map((e) => [e.computerKey, e.session.id, e.projectName]),
    ).toEqual([
      ["desktop:local", "local-new", "alpha"],
      ["wss://gateway.itool.tech#linux-vm", "vm-mid", "pubgm_all"],
      ["desktop:local", "local-old", "alpha"],
    ]);
  });

  it("persists sidebarSortStore between project and recent modes and normalizes invalid stored values", () => {
    resetDesktopStorageForTests({});
    expect(readSidebarSortMode()).toBe("project");
    expect(sidebarSortStore.getState().sortMode).toBe("project");

    setSidebarSortMode("recent");
    expect(readSidebarSortMode()).toBe("recent");
    expect(sidebarSortStore.getState().sortMode).toBe("recent");

    // Re-hydrating storage preserves saved value and falls back safely for unknown values
    resetDesktopStorageForTests({ desktopSidebarSort: "recent" });
    expect(sidebarSortStore.getState().sortMode).toBe("recent");

    resetDesktopStorageForTests({ desktopSidebarSort: "bogus" });
    expect(sidebarSortStore.getState().sortMode).toBe("project");
    expect(normalizeSidebarSortMode("recent")).toBe("recent");
    expect(normalizeSidebarSortMode("other")).toBe("project");

    setSidebarSortMode("project");
    expect(sidebarSortStore.getState().sortMode).toBe("project");
  });

  it("persists pinned session keys and sorts pinned sessions to the top in both project and recent modes", () => {
    resetDesktopStorageForTests({});
    expect(readPinnedSessions()).toEqual([]);
    expect(isSessionPinned("desktop:local", "s-old")).toBe(false);

    expect(togglePinnedSession("desktop:local", "s-old")).toBe(true);
    expect(isSessionPinned("desktop:local", "s-old")).toBe(true);
    expect(pinnedSessionsStore.getState().keys).toEqual([
      pinnedSessionKey("desktop:local", "s-old"),
    ]);

    // Storage rehydration keeps valid pinned keys and deduplicates.
    resetDesktopStorageForTests({
      desktopPinnedSessions: [
        "desktop:local:s-old",
        "desktop:local:s-old",
        "relay:win:w-old",
        "",
      ],
    });
    expect(pinnedSessionsStore.getState().keys).toEqual([
      "desktop:local:s-old",
      "relay:win:w-old",
    ]);

    // 1. Project mode: pinned session rises to top of its group, and its project rises above newer unpinned projects.
    const projects: ProjectSummary[] = [
      makeProject("/Users/dev/newer-proj", { createdAt: 90_000, lastActiveAt: 90_000 }),
      makeProject("/Users/dev/older-proj", { createdAt: 10_000, lastActiveAt: 20_000 }),
    ];
    const sessions: SessionSummary[] = [
      makeSession("s-newer-proj", "/Users/dev/newer-proj", 90_000, { updatedAt: 90_000 }),
      makeSession("s-new-in-old", "/Users/dev/older-proj", 20_000, { updatedAt: 20_000 }),
      makeSession("s-old", "/Users/dev/older-proj", 10_000, { updatedAt: 10_000 }),
    ];
    const pinnedIds = new Set(["s-old"]);
    const tree = desktopSessionTree(projects, sessions, { pinnedSessionIds: pinnedIds });
    expect(tree.groups.map((g) => g.name)).toEqual(["older-proj", "newer-proj"]);
    expect(tree.groups[0]!.sessions.map((s) => s.id)).toEqual(["s-old", "s-new-in-old"]);
    expect(
      sessionFamilies(tree.groups[0]!.sessions, pinnedIds).map((f) => f.root.id),
    ).toEqual(["s-old", "s-new-in-old"]);

    // 2. Recent mode (single computer): pinned older session sorts before newer unpinned sessions.
    const recent = recentSessionEntries("desktop:local", projects, sessions, {
      pinnedSessionIds: pinnedIds,
    });
    expect(recent.map((entry) => entry.session.id)).toEqual([
      "s-old",
      "s-newer-proj",
      "s-new-in-old",
    ]);

    // 3. Recent mode (cross-computer): pinned keys from any computer float gracefully to the top.
    const crossRecent = sortComputerSessionsByRecentActivity(
      [
        {
          key: "desktop:local",
          isLocal: true,
          online: true,
          loaded: true,
          projects,
          sessions,
        },
        {
          key: "relay:win",
          online: true,
          loaded: true,
          projects: [makeProject("C:\\Users\\dev\\win-proj", { createdAt: 5_000 })],
          sessions: [
            makeSession("w-old", "C:\\Users\\dev\\win-proj", 5_000, { updatedAt: 5_000 }),
          ],
        },
      ],
      { pinnedSessionKeys: new Set(["desktop:local:s-old", "relay:win:w-old"]) },
    );
    expect(crossRecent.map((entry) => `${entry.computerKey}:${entry.session.id}`)).toEqual([
      "desktop:local:s-old",
      "relay:win:w-old",
      "desktop:local:s-newer-proj",
      "desktop:local:s-new-in-old",
    ]);

    setSessionPinned("desktop:local", "s-old", false);
    expect(isSessionPinned("desktop:local", "s-old")).toBe(false);
    resetDesktopStorageForTests({});
  });

  it("resolves live pinned sidebar entries in exact pin order across projects and computers while omitting archived sessions", () => {
    const localProjects: ProjectSummary[] = [
      makeProject("/Users/dev/newer-proj", { createdAt: 90_000, lastActiveAt: 90_000 }),
      makeProject("/Users/dev/older-proj", { createdAt: 10_000, lastActiveAt: 20_000 }),
    ];
    const localSessions: SessionSummary[] = [
      makeSession("s-new", "/Users/dev/newer-proj", 90_000, { updatedAt: 90_000 }),
      makeSession("s-old", "/Users/dev/older-proj/runs/20261231-a/01", 10_000, {
        updatedAt: 10_000,
      }),
      makeSession("s-arch", "/Users/dev/older-proj", 30_000, {
        updatedAt: 30_000,
        archived: true,
      }),
    ];
    const remoteProjects: ProjectSummary[] = [
      makeProject("C:\\Users\\dev\\win-proj", { createdAt: 5_000, lastActiveAt: 5_000 }),
    ];
    const remoteSessions: SessionSummary[] = [
      makeSession("w-old", "C:\\Users\\dev\\win-proj", 5_000, { updatedAt: 5_000 }),
    ];

    const entries = resolvePinnedSidebarEntries(
      [
        "relay:win:w-old",
        "desktop:local:s-arch",
        "desktop:local:s-old",
        "desktop:local:missing",
        "desktop:local:s-new",
      ],
      [
        {
          key: "desktop:local",
          isLocal: true,
          online: true,
          loaded: true,
          projects: localProjects,
          sessions: localSessions,
        },
        {
          key: "relay:win",
          online: true,
          loaded: true,
          projects: remoteProjects,
          sessions: remoteSessions,
        },
      ],
    );

    expect(entries.map((entry) => `${entry.computerKey}:${entry.session.id}`)).toEqual([
      "relay:win:w-old",
      "desktop:local:s-old",
      "desktop:local:s-new",
    ]);
    expect(entries[0]?.projectName).toBe("win-proj");
    expect(entries[1]?.projectName).toBe("older-proj");
  });
});
