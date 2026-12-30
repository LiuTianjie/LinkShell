import type { SessionSummary, TerminalInfo } from "@linkshell/wire";
import { describe, expect, it, vi } from "vitest";
import type { ComputerHomeInput } from "../src/lib/all-computers-home";

const saved = new Map<string, string>();
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: (key: string) => saved.get(key) ?? null,
    setItemSync: (key: string, value: string) => saved.set(key, value),
  },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (obj: Record<string, unknown>) => obj.ios ?? obj.default },
  AppState: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
}));
vi.mock("../src/lib/client", () => ({
  useConnection: vi.fn(),
}));
vi.mock("../modules/link-layout", () => ({
  setNativeShortcutItems: vi.fn(),
  syncNativeLiveActivity: vi.fn(),
  endNativeLiveActivity: vi.fn(),
  isNativeLiveActivityAvailable: vi.fn(),
}));

const {
  buildMultiComputerItems,
  countWaitingSessionsAcrossComputers,
  normalizeSessionForReachability,
  searchMultiComputerItems,
} = await import("../src/lib/all-computers-home");
const { effectiveHomeScope, normalizeHomeScope } = await import("../src/lib/home-sort-store");

function makeSession(overrides: Partial<SessionSummary> & { id: string; cwd: string }): SessionSummary {
  return {
    agent: "claude",
    nativeId: overrides.id,
    state: "idle",
    pendingPermissions: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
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
    createdAt: 1_000,
    activeAt: 1_500,
    ...overrides,
  };
}

const NOW = new Date(2026, 5, 10, 14, 0, 0).getTime();

describe("all-computers home scope, aggregation, grouping, and search", () => {
  it("normalizes home scope and collapses single-computer setups to current", () => {
    expect(normalizeHomeScope("all")).toBe("all");
    expect(normalizeHomeScope("current")).toBe("current");
    expect(normalizeHomeScope(null)).toBe("all");
    expect(effectiveHomeScope("all", 1)).toBe("current");
    expect(effectiveHomeScope("all", 0)).toBe("current");
    expect(effectiveHomeScope("all", 2)).toBe("all");
    expect(effectiveHomeScope("current", 3)).toBe("current");
  });

  it("downgrades stale running/waiting cached sessions on offline computers to offline", () => {
    const waiting = makeSession({
      id: "s-stale",
      cwd: "/Users/me/app",
      state: "waiting",
      pendingPermissions: 2,
      permission: { requestId: "req-1", title: "Run rm", options: [] },
    });
    const normalized = normalizeSessionForReachability(waiting, false);
    expect(normalized.state).toBe("offline");
    expect(normalized.pendingPermissions).toBe(0);
    expect(normalized.permission).toBeUndefined();

    // Online sessions remain untouched.
    expect(normalizeSessionForReachability(waiting, true)).toBe(waiting);
  });

  it("aggregates waiting approvals, running sessions, locked banners, and recent timeline across computers", () => {
    const inputs: ComputerHomeInput[] = [
      {
        computerKey: "gw#mac",
        computerName: "MacBook Pro",
        online: true,
        connecting: false,
        locked: false,
        loaded: true,
        cached: false,
        sessions: [
          makeSession({
            id: "s-mac-wait",
            title: "Deploy gateway",
            cwd: "/Users/dev/linkshell",
            state: "waiting",
            pendingPermissions: 1,
            permission: { requestId: "r1", title: "Run deploy", options: [] },
            updatedAt: NOW - 10_000,
          }),
          makeSession({
            id: "s-mac-idle",
            title: "Fix tests",
            cwd: "/Users/dev/linkshell",
            state: "idle",
            updatedAt: NOW - 60_000,
          }),
        ],
        terminals: [],
      },
      {
        computerKey: "gw#win",
        computerName: "Windows Rig",
        online: true,
        connecting: false,
        locked: false,
        loaded: true,
        cached: false,
        sessions: [
          makeSession({
            id: "s-win-run",
            title: "Build media exe",
            cwd: "C:\\src\\linkshell",
            state: "running",
            updatedAt: NOW - 5_000,
          }),
        ],
        terminals: [
          makeTerminal({ id: "t-win", title: "pnpm build", cwd: "C:\\src\\linkshell", command: "pnpm build", activeAt: NOW - 2_000 }),
        ],
      },
      {
        computerKey: "gw#linux",
        computerName: "Linux Box",
        online: false,
        connecting: false,
        locked: false,
        loaded: true,
        cached: true,
        sessions: [
          // Stale cached running session must not show in live Running or Waiting.
          makeSession({
            id: "s-linux-cached",
            title: "Old cached job",
            cwd: "/home/dev/srv",
            state: "waiting",
            pendingPermissions: 1,
            updatedAt: NOW - 120_000,
          }),
        ],
        terminals: [],
      },
      {
        computerKey: "gw#locked",
        computerName: "Work Mini",
        online: true,
        connecting: false,
        locked: true,
        loaded: false,
        cached: false,
        sessions: [
          makeSession({ id: "s-secret", cwd: "/secret", state: "waiting", pendingPermissions: 1 }),
        ],
        terminals: [],
      },
    ];

    const built = buildMultiComputerItems(inputs, NOW, "zh", {
      sortMode: "recent",
      multiComputer: true,
    });

    expect(built.waiting).toBe(1);
    expect(built.running).toBe(2); // s-win-run + busy terminal t-win
    expect(countWaitingSessionsAcrossComputers(inputs)).toBe(1);

    // Locked computer surfaces a locked banner and leaks zero sessions.
    expect(built.items.some((item) => item.type === "locked-banner" && item.computerKey === "gw#locked")).toBe(true);
    expect(built.items.some((item) => item.type === "row" && item.session.id === "s-secret")).toBe(false);

    // NeedCard carries computerKey and computerName.
    const need = built.items.find((item) => item.type === "need");
    expect(need).toMatchObject({
      type: "need",
      computerKey: "gw#mac",
      computerName: "MacBook Pro",
    });

    // Cached offline session stays in Today bucket with normalized offline state.
    const cachedRow = built.items.find((item) => item.type === "row" && item.session.id === "s-linux-cached");
    expect(cachedRow).toMatchObject({
      type: "row",
      computerKey: "gw#linux",
      computerName: "Linux Box",
      session: { state: "offline", pendingPermissions: 0 },
    });
  });

  it("groups By Project as Computer -> Project -> Session without colliding identical paths across computers", () => {
    const inputs: ComputerHomeInput[] = [
      {
        computerKey: "gw#mac-a",
        computerName: "Mac A",
        online: true,
        connecting: false,
        locked: false,
        loaded: true,
        cached: false,
        sessions: [makeSession({ id: "a1", cwd: "/Users/me/repo", updatedAt: NOW - 10_000 })],
        terminals: [],
      },
      {
        computerKey: "gw#mac-b",
        computerName: "Mac B",
        online: true,
        connecting: false,
        locked: false,
        loaded: true,
        cached: false,
        sessions: [makeSession({ id: "b1", cwd: "/Users/me/repo", updatedAt: NOW - 5_000 })],
        terminals: [],
      },
    ];

    const built = buildMultiComputerItems(inputs, NOW, "en", {
      sortMode: "project",
      multiComputer: true,
      foldedGroups: { "gw#mac-a\n/Users/me/repo": true },
    });

    const computerHeaders = built.items.filter((item) => item.type === "computer-header");
    expect(computerHeaders.map((item) => item.computerKey)).toEqual(["gw#mac-b", "gw#mac-a"]);

    const projectHeaders = built.items.filter((item) => item.type === "project-header");
    expect(projectHeaders).toHaveLength(2);
    // Folding /Users/me/repo on Mac A leaves /Users/me/repo on Mac B expanded.
    expect(projectHeaders.find((p) => p.computerKey === "gw#mac-a")?.collapsed).toBe(true);
    expect(projectHeaders.find((p) => p.computerKey === "gw#mac-b")?.collapsed).toBe(false);

    const rows = built.items.filter((item) => item.type === "row");
    expect(rows.map((r) => r.session.id)).toEqual(["b1"]);
  });

  it("matches computer names and session fields in cross-computer search", () => {
    const inputs: ComputerHomeInput[] = [
      {
        computerKey: "gw#mac",
        computerName: "Mac Studio",
        online: true,
        connecting: false,
        locked: false,
        loaded: true,
        cached: false,
        sessions: [
          makeSession({ id: "s1", title: "Fix auth", cwd: "/Users/me/app", updatedAt: NOW }),
          makeSession({ id: "s2", title: "Old auth", cwd: "/Users/me/app", archived: true, updatedAt: NOW - 1000 }),
        ],
        terminals: [],
      },
      {
        computerKey: "gw#win",
        computerName: "Windows Box",
        online: true,
        connecting: false,
        locked: false,
        loaded: true,
        cached: false,
        sessions: [makeSession({ id: "s3", title: "Fix auth", cwd: "C:\\app", updatedAt: NOW - 500 })],
        terminals: [],
      },
    ];

    const studioOnly = searchMultiComputerItems(inputs, "studio auth", "en", true);
    const rows = studioOnly.filter((item) => item.type === "row");
    expect(rows.map((r) => `${r.computerKey}:${r.session.id}`)).toEqual(["gw#mac:s1", "gw#mac:s2"]);
    expect(rows[0]?.computerName).toBe("Mac Studio");

    const allAuth = searchMultiComputerItems(inputs, "auth", "en", true).filter((item) => item.type === "row");
    expect(allAuth.map((r) => r.session.id)).toEqual(["s1", "s3", "s2"]);
  });
});
