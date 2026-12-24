import type { SessionSummary, TerminalInfo } from "@linkshell/wire";
import { describe, expect, it } from "vitest";
import { buildHomeProjectGroups, normalizeHomeSortMode } from "../src/lib/home-sort";

function makeSession(overrides: Partial<SessionSummary> & { id: string; cwd: string }): SessionSummary {
  return {
    agent: "claude",
    nativeId: overrides.id,
    state: "idle",
    pendingPermissions: 0,
    createdAt: 1000,
    updatedAt: 2000,
    lastSeq: 1,
    archived: false,
    ...overrides,
  };
}

function makeTerminal(overrides: Partial<TerminalInfo> & { id: string; cwd: string }): TerminalInfo {
  return {
    title: "zsh",
    cols: 80,
    rows: 24,
    createdAt: 1000,
    activeAt: 1500,
    ...overrides,
  };
}

describe("home session sorting and project grouping", () => {
  it("normalizes sort mode safely", () => {
    expect(normalizeHomeSortMode("project")).toBe("project");
    expect(normalizeHomeSortMode("recent")).toBe("recent");
    expect(normalizeHomeSortMode("unknown")).toBe("recent");
    expect(normalizeHomeSortMode(null)).toBe("recent");
  });

  it("consolidates worktree sessions under source project and ranks pinned then recent groups first", () => {
    const sessions: SessionSummary[] = [
      makeSession({ id: "s1", cwd: "/Users/dev/alpha", updatedAt: 1000 }),
      makeSession({
        id: "s2",
        cwd: "/Users/dev/.linkshell/worktrees/alpha-wt",
        worktree: { source: "/Users/dev/alpha", branch: "linkshell/feat" },
        state: "running",
        updatedAt: 3000,
      }),
      makeSession({ id: "s3", cwd: "/Users/dev/beta", updatedAt: 5000 }),
      makeSession({ id: "s4", cwd: "/Users/dev/gamma", state: "error", updatedAt: 2000 }),
    ];
    const terminals: TerminalInfo[] = [
      makeTerminal({ id: "t1", cwd: "/Users/dev/beta", activeAt: 4000 }),
    ];

    const groups = buildHomeProjectGroups(sessions, terminals, new Set(["s4"]));
    expect(groups.map((g) => g.name)).toEqual(["gamma", "beta", "alpha"]);

    const gamma = groups[0]!;
    expect(gamma.hasPinned).toBe(true);
    expect(gamma.errorCount).toBe(1);

    const beta = groups[1]!;
    expect(beta.entries).toHaveLength(2);
    expect(beta.entries[0]?.kind).toBe("session");
    expect(beta.entries[1]?.kind).toBe("terminal");

    const alpha = groups[2]!;
    expect(alpha.entries).toHaveLength(2);
    expect(alpha.runningCount).toBe(1);
    expect(alpha.entries.map((e) => (e.kind === "session" ? e.session.id : e.terminal.id))).toEqual(["s2", "s1"]);
  });
});
