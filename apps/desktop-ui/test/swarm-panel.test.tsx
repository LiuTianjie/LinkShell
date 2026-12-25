// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import type {
  ClientActions,
  ClientState,
  ClientStore,
  HostLink,
  HostStreams,
  SessionView,
} from "@linkshell/client-core";
import {
  RPC_METHOD_NOT_FOUND,
  RpcError,
  type MethodResult,
  type SessionSummary,
  type SubagentInfo,
  type SwarmPost,
  type SwarmSnapshot,
} from "@linkshell/wire";
import { I18nProvider, setDesktopLocalePreference } from "../src/core/i18n";
import { engine } from "../src/core/engine";
import { routerStore } from "../src/core/router-store";
import { resetDesktopStorageForTests } from "../src/core/storage";
import type { Computer, Connection } from "../src/core/connections";
import {
  InspectorWorkbench,
  SwarmPanel,
  openInspectorTab,
  resetInspectorTabsForTests,
  resetSwarmDiscoveryForTests,
} from "../src/features/inspector";
import { getInspectorScopeTabs } from "../src/features/inspector/inspector-tabs-store";
import {
  buildSwarmThreadGroups,
  computeHiveLayout,
  computeMentionsLayout,
  deriveSwarmAtSeq,
  extractPostSeqReferences,
  formatMemberWorkspace,
  formatSwarmElapsed,
  formatSwarmPostTime,
  generateSwarmGraphSvg,
  mergeSwarmSnapshot,
  swarmMemberToneIndex,
} from "../src/features/inspector/swarm-graph";
import { SessionHeaderActions } from "../src/features/session/SessionHeaderActions";
import {
  MarkdownView,
  clearParsedMarkdownForTests,
} from "../src/features/session/MarkdownView";
import { SessionComposer } from "../src/features/session/SessionComposer";
import {
  DialogProvider,
  clearToasts,
  toastStore,
} from "../src/primitives";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function makeSampleSwarm(overrides?: Partial<SwarmSnapshot>): SwarmSnapshot {
  const shotPath = "/brain/verifier/light-verify.png";
  return {
    swarmId: "swarm-demo-001",
    title: "Desktop flagship craft & Swarm Board",
    createdAt: "2026-12-24T12:00:00Z",
    live: true,
    head: 5,
    sinceSeq: 0,
    plan: {
      goal: {
        title: "Add Antigravity Swarm Board",
        line: "Ship 4-view Swarm inspector with live polling and graph playback.",
      },
      tasks: {
        "swarm-backend": "Wire sessions.swarm RPC and host reader",
        "swarm-ui": "Build Overview, Board, Members, and Graph views",
        verifier: "Run automated and visual light/dark checks",
        monitor: "Watch board for stalls",
      },
      threads: [
        {
          id: "t-backend",
          title: "Backend Protocol",
          goal: "Host RPC and screenshot confinement.",
          tasks: ["swarm-backend"],
        },
        {
          id: "t-frontend",
          title: "Desktop Workspace",
          goal: "Calm LinkShell 4-view inspector.",
          tasks: ["swarm-ui"],
        },
      ],
    },
    members: [
      {
        name: "coordinator",
        role: "coordinator",
        state: "working",
        model: "gemini-4-neon-xhigh",
        workspaceMode: "inherit",
        lastPostSeq: 5,
        killed: false,
      },
      {
        name: "swarm-ui",
        role: "worker",
        state: "working",
        model: "gemini-4-neon-xhigh",
        workspaceMode: "share",
        workspace: "/Users/dev/worktrees/swarm-ui-123",
        conversationId: "conv-ui",
        toolCallId: "tc-swarm-ui",
        task: "Build Overview, Board, Members, and Graph views",
        currentActivity: "Editing SwarmPanel.tsx",
        lastPostSeq: 3,
        killed: false,
      },
      {
        name: "monitor",
        role: "worker",
        state: "waiting",
        model: "gemini-4-neon-high",
        workspaceMode: "inherit",
        conversationId: "conv-monitor",
        task: "Watch board for stalls",
        lastPostSeq: 4,
        killed: false,
      },
      {
        name: "swarm-backend",
        role: "worker",
        state: "killed",
        model: "gemini-4-neon-xhigh",
        workspaceMode: "share",
        workspace: "/Users/dev/worktrees/swarm-backend-456",
        conversationId: "conv-backend",
        toolCallId: "tc-swarm-backend",
        task: "Wire sessions.swarm RPC and host reader",
        lastPostSeq: 2,
        killed: true,
      },
      {
        name: "verifier",
        role: "worker",
        state: "killed",
        model: "gemini-4-neon-high",
        workspaceMode: "inherit",
        conversationId: "conv-verifier",
        toolCallId: "tc-verifier",
        task: "Run automated and visual light/dark checks",
        lastPostSeq: 5,
        killed: true,
      },
    ],
    posts: [
      {
        seq: 1,
        agent: "coordinator",
        kind: "brief",
        text: "@swarm-backend Own packages/wire and host RPC.",
        mentions: ["swarm-backend"],
        time: "2026-12-24 20:00:00",
      },
      {
        seq: 2,
        agent: "swarm-backend",
        text: "@coordinator [done] Stage 1 backend landed with tests. Reference #1.",
        mentions: ["coordinator"],
        tags: ["done"],
        time: "2026-12-24 20:45:00",
      },
      {
        seq: 3,
        agent: "swarm-ui",
        text: "@coordinator Building all 4 views based on #2. ".repeat(14),
        truncated: true,
        mentions: ["coordinator"],
        time: "2026-12-24 21:15:00",
      },
      {
        seq: 4,
        agent: "monitor",
        text: "@swarm-ui [stall] Checking progress on #3.",
        mentions: ["swarm-ui"],
        tags: ["stall"],
        time: "2026-12-24 21:40:00",
      },
      {
        seq: 5,
        agent: "coordinator",
        text: "@all [done] Verified light mode build.\nScreenshot: /brain/verifier/light-verify.png | Light mode verification",
        mentions: ["all", "swarm-ui"],
        tags: ["done"],
        screenshots: [
          {
            seq: 5,
            agent: "coordinator",
            path: shotPath,
            caption: "Light mode verification",
            time: "2026-12-24 22:55:00",
          },
        ],
        time: "2026-12-24 22:55:00",
      },
    ],
    ...overrides,
  };
}

interface MockSwarmRig {
  connection: Connection;
  store: ClientStore;
  loadSwarmSpy: ReturnType<typeof vi.fn>;
  callSpy: ReturnType<typeof vi.fn>;
}

function createMockSwarmRig(options?: {
  computerKey?: string;
  sessionId?: string;
  sessionAgent?: string;
  turnMode?: string;
  subagents?: SubagentInfo[];
  status?: ClientState["status"];
  loadSwarmImpl?: (
    sessionId: string,
    opts?: { afterSeq?: number; postSeq?: number; screenshotPath?: string },
  ) => Promise<MethodResult<"sessions.swarm">>;
}): MockSwarmRig {
  const computerKey = options?.computerKey ?? "comp-swarm";
  const sessionId = options?.sessionId ?? "antigravity:sess-swarm-1";
  const cwd = "/Users/dev/project";

  const loadSwarmSpy = vi.fn(
    options?.loadSwarmImpl ??
      (async () => ({
        swarm: makeSampleSwarm(),
      })),
  );

  const callSpy = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "sessions.swarm") {
      return await loadSwarmSpy(String(params.sessionId ?? sessionId), {
        afterSeq: typeof params.afterSeq === "number" ? params.afterSeq : undefined,
        postSeq: typeof params.postSeq === "number" ? params.postSeq : undefined,
        screenshotPath:
          typeof params.screenshotPath === "string" ? params.screenshotPath : undefined,
      });
    }
    if (method === "git.info") return { git: null };
    if (method === "ports.list") return { ports: [] };
    if (method === "mcp.apps") return { apps: [] };
    return {};
  });

  const session: SessionSummary = {
    id: sessionId,
    agent: options?.sessionAgent ?? "antigravity",
    nativeId: "sess-swarm-1",
    title: "Swarm Coordinator",
    cwd,
    state: "running",
    pendingPermissions: 0,
    createdAt: Date.now() - 10_000,
    updatedAt: Date.now(),
    lastSeq: 12,
    archived: false,
  };

  const view: SessionView = {
    sessionId,
    items: [],
    permissions: [],
    turnActive: true,
    turnMode: options?.turnMode,
    pending: [],
    subagents: [],
    tasks: {},
    sides: [],
  } as unknown as SessionView;

  const store = createStore<ClientState & ClientActions>()(() => ({
    status: options?.status ?? "online",
    machine: {
      id: "m-1",
      hostname: "dev-mac",
      platform: "darwin",
      version: "0.14.0",
      protocol: 5,
      home: "/Users/dev",
      agents: [
        {
          id: "antigravity",
          label: "Antigravity",
          installed: true,
          tier: "desktop",
          capabilities: {
            interrupt: true,
            steer: false,
            permissions: true,
            images: true,
            fork: false,
            models: true,
            modes: true,
          },
        },
      ],
    },
    sessions: { [sessionId]: session },
    views: { [sessionId]: view },
    ready: { [sessionId]: true },
    queueing: {},
    outbox: {},
    workflows: {},
    subagentViews: {},
    subagents: { [sessionId]: options?.subagents ?? [] },
    tasks: { [sessionId]: {} },
    sides: { [sessionId]: [] },
    loadSwarm: loadSwarmSpy,
    gitInfo: vi.fn(async () => undefined),
    loadTasks: vi.fn(async () => []),
    loadSubagents: vi.fn(async () => options?.subagents ?? []),
    loadSides: vi.fn(async () => []),
    openSubagent: vi.fn(async () => true),
    closeSubagent: vi.fn(() => undefined),
  }) as unknown as ClientState & ClientActions);

  const computer: Computer = {
    key: computerKey,
    machine: {
      id: "m-1",
      name: "Dev Mac",
      platform: "darwin",
    },
  } as unknown as Computer;

  const connection = {
    computer,
    store,
    link: {
      call: callSpy,
      onNotification: () => () => {},
      onOnline: () => () => {},
    } as unknown as HostLink,
    streams: {} as unknown as HostStreams,
    sessions: {
      acquire: () => () => {},
    },
  } as unknown as Connection;

  return { connection, store, loadSwarmSpy, callSpy };
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe("swarm-graph.ts pure derivation, geometry & SVG export", () => {
  it("merges incremental snapshots and formats timestamps, elapsed durations, refs, and workspaces", () => {
    const base = makeSampleSwarm({ head: 2, posts: makeSampleSwarm().posts.slice(0, 2) });
    const delta: SwarmSnapshot = {
      ...base,
      head: 3,
      sinceSeq: 2,
      posts: [makeSampleSwarm().posts[2]!],
    };
    const merged = mergeSwarmSnapshot(base, delta);
    expect(merged.posts.map((p) => p.seq)).toEqual([1, 2, 3]);
    expect(merged.sinceSeq).toBe(0);
    expect(merged.head).toBe(3);

    expect(formatSwarmPostTime("2026-12-24 20:45:55")).toBe("20:45");
    expect(formatSwarmElapsed(makeSampleSwarm().posts, 5)).toBe("2h 55m");
    expect(formatSwarmElapsed(makeSampleSwarm().posts, 2)).toBe("45m");

    const refs = extractPostSeqReferences(
      "Follows #1 and #2, ignore `#3`, self #4, and missing #99.\n```\n#5\n```",
      4,
      new Set([1, 2, 3, 4, 5]),
    );
    expect(refs).toEqual([1, 2]);

    expect(
      formatMemberWorkspace({
        workspaceMode: "share",
        workspace: "/Users/dev/worktrees/abc/swarm-ui",
      }),
    ).toBe("share · …/abc/swarm-ui");

    expect(swarmMemberToneIndex("coordinator")).toBe(0);
    expect(swarmMemberToneIndex("swarm-ui")).toBe(swarmMemberToneIndex("swarm-ui"));
    expect(swarmMemberToneIndex("swarm-ui")).toBeGreaterThanOrEqual(1);
    expect(swarmMemberToneIndex("swarm-ui")).toBeLessThan(8);
  });

  it("derives exact member progress, thread ratios, and mention edges at any playback seq", () => {
    const swarm = makeSampleSwarm();
    const groups = buildSwarmThreadGroups(swarm, "Other");
    expect(groups.map((g) => g.title)).toEqual([
      "Backend Protocol",
      "Desktop Workspace",
      "Other",
    ]);
    expect(groups[2]?.memberNames).toEqual(["monitor", "verifier"]);

    const at1 = deriveSwarmAtSeq(swarm, 1);
    expect(at1.seq).toBe(1);
    expect(at1.doneWorkers).toBe(0);
    expect(at1.memberByName.get("swarm-backend")?.appeared).toBe(true);
    expect(at1.memberByName.get("swarm-backend")?.done).toBe(false);
    expect(at1.memberByName.get("swarm-ui")?.appeared).toBe(false);
    expect(at1.edges).toEqual([
      { from: "coordinator", to: "swarm-backend", directCount: 1, viaAllCount: 0, totalCount: 1 },
    ]);

    const at2 = deriveSwarmAtSeq(swarm, 2);
    expect(at2.memberByName.get("swarm-backend")?.done).toBe(true);
    expect(at2.threads[0]?.doneCount).toBe(1);
    expect(at2.threads[0]?.totalCount).toBe(1);
    expect(at2.threads[0]?.status).toBe("complete");

    const atHead = deriveSwarmAtSeq(swarm, 5);
    expect(atHead.seq).toBe(5);
    expect(atHead.allMentionCount).toBe(1);
    expect(atHead.totalWorkers).toBe(4);
    // swarm-backend (done+killed) and verifier (killed) count as done at head
    expect(atHead.doneWorkers).toBe(2);
    const coordToUi = atHead.edges.find(
      (e) => e.from === "coordinator" && e.to === "swarm-ui",
    );
    expect(coordToUi).toEqual({
      from: "coordinator",
      to: "swarm-ui",
      directCount: 1,
      viaAllCount: 1,
      totalCount: 2,
    });

    // Idle waiting/stopped thread MUST be "pending" (never terracotta "active") at live head
    const otherThread = atHead.threads.find((t) => t.isOther);
    expect(otherThread?.status).toBe("pending");
    // Working thread (swarm-ui) is "active"
    const frontendThread = atHead.threads.find((t) => t.id === "t-frontend");
    expect(frontendThread?.status).toBe("active");
    // Completed thread (swarm-backend) is "complete"
    const backendThread = atHead.threads.find((t) => t.id === "t-backend");
    expect(backendThread?.status).toBe("complete");
  });

  it("spaces 2- and 3-member Hive hexes with zero horizontal label collision and clamps labels to <= 8 chars", () => {
    const denseSwarm = makeSampleSwarm({
      plan: {
        threads: [
          { id: "t-two", title: "Two Workers", tasks: ["swarm-backend", "qa-visual"] },
          { id: "t-three", title: "Three Workers", tasks: ["swarm-ui", "i18n-polish", "doc-writer"] },
        ],
      },
      members: [
        { name: "coordinator", role: "coordinator", state: "working", killed: false },
        { name: "swarm-backend", role: "worker", state: "working", killed: false },
        { name: "qa-visual", role: "worker", state: "waiting", killed: false },
        { name: "swarm-ui", role: "worker", state: "working", killed: false },
        { name: "i18n-polish", role: "worker", state: "waiting", killed: false },
        { name: "doc-writer", role: "worker", state: "stopped", killed: false },
      ],
    });
    const derived = deriveSwarmAtSeq(denseSwarm, 5);
    const hive = computeHiveLayout(derived);

    const twoCell = hive.cells.find((c) => c.id === "t-two")!;
    expect(twoCell.members).toHaveLength(2);
    expect(Math.abs(twoCell.members[1]!.x - twoCell.members[0]!.x)).toBeGreaterThanOrEqual(66);
    for (const m of twoCell.members) {
      expect(m.shortLabel.length).toBeLessThanOrEqual(8);
    }

    // 3 members wrap into 2 rows (2 on row 1, 1 on row 2) instead of 3-across
    const threeCell = hive.cells.find((c) => c.id === "t-three")!;
    expect(threeCell.members).toHaveLength(3);
    expect(threeCell.members[0]!.y).toBeCloseTo(threeCell.members[1]!.y, 2);
    expect(threeCell.members[2]!.y).toBeGreaterThan(threeCell.members[0]!.y + 25);
    expect(Math.abs(threeCell.members[1]!.x - threeCell.members[0]!.x)).toBeGreaterThanOrEqual(66);
  });

  it("computes equidistant flat-top axial Hive hex layout including ring-2 overflow", () => {
    const swarm = makeSampleSwarm();
    const derived = deriveSwarmAtSeq(swarm, 5);
    const hive = computeHiveLayout(derived, { radius: 80, gap: 6 });

    expect(hive.cells[0]?.kind).toBe("coordinator");
    expect(hive.cells[0]?.cx).toBe(0);
    expect(hive.cells[0]?.cy).toBe(0);
    expect(hive.cells.length).toBe(4); // coordinator + 2 plan threads + Other

    const expectedDist = Math.sqrt(3) * (80 + 6);
    for (const cell of hive.cells.slice(1)) {
      const dist = Math.hypot(cell.cx, cell.cy);
      expect(dist).toBeCloseTo(expectedDist, 4);
      expect(cell.points.split(" ")).toHaveLength(6);
    }

    // Ring-2 overflow (8 threads)
    const manyThreads = makeSampleSwarm({
      plan: {
        threads: Array.from({ length: 8 }, (_, idx) => ({
          id: `t-${idx}`,
          title: `Thread ${idx + 1}`,
          tasks: [],
        })),
      },
    });
    const bigHive = computeHiveLayout(deriveSwarmAtSeq(manyThreads, 5));
    expect(bigHive.cells).toHaveLength(10); // coord + 8 + Other
    expect(bigHive.viewBox).not.toContain("NaN");
  });

  it("computes Mentions edge weights and hideInactive / expandAll filtering accurately", () => {
    const swarm = makeSampleSwarm();
    const derived = deriveSwarmAtSeq(swarm, 5);

    const allNoExpand = computeMentionsLayout(derived, {
      hideInactive: false,
      expandAll: false,
    });
    expect(allNoExpand.nodes).toHaveLength(5);
    expect(allNoExpand.nodes[0]?.member.name).toBe("coordinator");
    expect(allNoExpand.edges.every((e) => !e.viaAll)).toBe(true);

    const expanded = computeMentionsLayout(derived, {
      hideInactive: false,
      expandAll: true,
    });
    expect(expanded.edges.some((e) => e.viaAll)).toBe(true);
    expect(expanded.edges.length).toBeGreaterThan(allNoExpand.edges.length);
    // When both direct and viaAll edges exist between the same pair, their badge coordinates stay well separated
    const directCoordUi = expanded.edges.find(
      (e) => e.from === "coordinator" && e.to === "swarm-ui" && !e.viaAll,
    )!;
    const viaAllCoordUi = expanded.edges.find(
      (e) => e.from === "coordinator" && e.to === "swarm-ui" && e.viaAll,
    )!;
    expect(
      Math.hypot(
        viaAllCoordUi.labelX - directCoordUi.labelX,
        viaAllCoordUi.labelY - directCoordUi.labelY,
      ),
    ).toBeGreaterThanOrEqual(24);

    const activeOnly = computeMentionsLayout(derived, {
      hideInactive: true,
      expandAll: false,
    });
    // Excludes retired members swarm-backend & verifier
    expect(activeOnly.nodes.map((n) => n.member.name)).toEqual([
      "coordinator",
      "monitor",
      "swarm-ui",
    ]);
    expect(
      activeOnly.edges.every(
        (e) => e.from !== "swarm-backend" && e.to !== "swarm-backend",
      ),
    ).toBe(true);
  });

  it("generates standalone valid XML SVG snapshots for both Hive and Mentions in light & dark", () => {
    const derived = deriveSwarmAtSeq(makeSampleSwarm(), 5);
    const hiveLight = generateSwarmGraphSvg("hive", derived, { theme: "light" });
    expect(hiveLight).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(hiveLight).toContain("<polygon");
    expect(hiveLight).toContain("Add Antigravity Swarm Board");
    expect(hiveLight).not.toContain("NaN");

    const mentionsDark = generateSwarmGraphSvg("mentions", derived, {
      theme: "dark",
      expandAll: true,
    });
    expect(mentionsDark).toContain("<marker id=\"ls-swarm-arrow\"");
    expect(mentionsDark).toContain("<path d=\"M ");
    expect(mentionsDark).toContain('stroke-dasharray="4 4"');
    expect(mentionsDark).not.toContain("NaN");
  });
});

describe("SwarmPanel 4-view UI, lazy loading, polling & workbench integration", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetDesktopStorageForTests();
    resetInspectorTabsForTests();
    resetSwarmDiscoveryForTests();
    clearToasts();
    setDesktopLocalePreference("en");
    routerStore.setState({
      inspectorOpen: true,
      inspectorTab: "new-tab",
      inspectorWidth: 480,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    engine.state.setState({ connection: undefined, computers: [] });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders all 4 views: Overview (threads + lazy screenshots + lightbox), Board (filter/expand/jump), Members (groups + subagent click), Graph (Hive/Mentions/scrubber/export)", async () => {
    const fullPost3: SwarmPost = {
      seq: 3,
      agent: "swarm-ui",
      text: "@coordinator FULL UNTRUNCATED BODY WITH COMPLETE DETAILS AND #2 LINK.",
      mentions: ["coordinator"],
      time: "2026-12-24 21:15:00",
    };

    const rig = createMockSwarmRig({
      loadSwarmImpl: async (_sid, opts) => {
        const base = makeSampleSwarm();
        if (opts?.postSeq === 3) {
          return { swarm: { ...base, sinceSeq: opts.afterSeq ?? 0, posts: [] }, post: fullPost3 };
        }
        if (opts?.screenshotPath === "/brain/verifier/light-verify.png") {
          return {
            swarm: { ...base, sinceSeq: opts.afterSeq ?? 0, posts: [] },
            screenshot: { mimeType: "image/png", dataUrl: TINY_PNG_DATA_URL },
          };
        }
        if (opts?.afterSeq && opts.afterSeq > 0) {
          return { swarm: { ...base, sinceSeq: opts.afterSeq, posts: [] } };
        }
        return { swarm: base };
      },
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <SwarmPanel
              computerKey="comp-swarm"
              sessionId="antigravity:sess-swarm-1"
              connection={rig.connection}
              online={true}
              active={true}
              cwd="/Users/dev/project"
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });
    await flushMicrotasks(6);

    // 1. Overview: Goal banner, threads (including Other), lazy screenshot thumbnail & lightbox
    expect(container.querySelector('[data-testid="swarm-view-overview"]')).not.toBeNull();
    expect(container.textContent).toContain("Add Antigravity Swarm Board");
    expect(container.textContent).toContain("Backend Protocol");
    expect(container.textContent).toContain("Desktop Workspace");
    expect(container.textContent).toContain("Other");
    expect(container.querySelector('[data-testid="swarm-live-pill"]')?.textContent).toContain("Live");

    // Lazy screenshot fetched and rendered
    expect(rig.loadSwarmSpy).toHaveBeenCalledWith(
      "antigravity:sess-swarm-1",
      expect.objectContaining({ screenshotPath: "/brain/verifier/light-verify.png" }),
    );
    const thumbBtn = container.querySelector<HTMLButtonElement>(
      ".ls-swarm-shot-card__thumb-btn",
    );
    expect(thumbBtn).not.toBeNull();
    expect(thumbBtn?.querySelector("img")?.getAttribute("src")).toBe(TINY_PNG_DATA_URL);

    // Clicking screenshot opens ImageLightboxDialog with full image
    await act(async () => {
      thumbBtn?.click();
    });
    const lightboxStage = document.querySelector(".ls-lightbox-stage");
    expect(lightboxStage).not.toBeNull();
    expect(lightboxStage?.querySelector("img")?.getAttribute("src")).toBe(
      TINY_PNG_DATA_URL,
    );
    const closeLightbox = document.querySelector<HTMLButtonElement>(
      'dialog .ls-dialog-close, dialog button[aria-label="Close"]',
    );
    if (closeLightbox) {
      await act(async () => {
        closeLightbox.click();
      });
    }

    // 2. Board view: filter by tag, search, expand truncated post via postSeq, jump via #seq
    const tabs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.ls-swarm-tablist [role="tab"]'),
    );
    expect(tabs).toHaveLength(4);
    await act(async () => {
      tabs[1]!.click(); // Board
    });
    expect(container.querySelector('[data-testid="swarm-view-board"]')).not.toBeNull();
    expect(container.querySelectorAll(".ls-swarm-post")).toHaveLength(5);

    // Filter by author Select
    const authorSelect = container.querySelector<HTMLSelectElement>(
      '.ls-swarm-author-select select',
    );
    expect(authorSelect).not.toBeNull();
    await act(async () => {
      if (authorSelect) {
        authorSelect.value = "swarm-backend";
        authorSelect.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    expect(container.querySelectorAll(".ls-swarm-post")).toHaveLength(1);
    expect(container.querySelector('[data-post-seq="2"]')).not.toBeNull();

    // Reset author filter to All
    await act(async () => {
      if (authorSelect) {
        authorSelect.value = "__all__";
        authorSelect.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    expect(container.querySelectorAll(".ls-swarm-post")).toHaveLength(5);

    // Filter by [stall] tag pill
    const stallBtn = container.querySelector<HTMLButtonElement>(
      '.ls-swarm-tag-pill[data-tag="stall"]',
    );
    await act(async () => {
      stallBtn?.click();
    });
    expect(container.querySelectorAll(".ls-swarm-post")).toHaveLength(1);
    expect(container.querySelector('[data-post-seq="4"]')).not.toBeNull();

    // Reset tag filter to All
    const allTagBtn = container.querySelector<HTMLButtonElement>(
      '.ls-swarm-tag-pill[data-tag="all"]',
    );
    await act(async () => {
      allTagBtn?.click();
    });
    expect(container.querySelectorAll(".ls-swarm-post")).toHaveLength(5);

    // Expand truncated post #3 triggers postSeq: 3 fetch and reveals full body
    const post3 = container.querySelector<HTMLElement>('[data-post-seq="3"]');
    const expandBtn = post3?.querySelector<HTMLButtonElement>(".ls-swarm-post__expand-btn");
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      expandBtn?.click();
    });
    await flushMicrotasks(4);
    expect(rig.loadSwarmSpy).toHaveBeenCalledWith(
      "antigravity:sess-swarm-1",
      expect.objectContaining({ postSeq: 3 }),
    );
    expect(post3?.textContent).toContain("FULL UNTRUNCATED BODY");

    // Click inline #2 reference pill highlights post #2
    const refBtn = post3?.querySelector<HTMLButtonElement>('[data-ref-seq="2"]');
    expect(refBtn).not.toBeNull();
    await act(async () => {
      refBtn?.click();
    });
    expect(
      container.querySelector('[data-post-seq="2"]')?.getAttribute("data-highlighted"),
    ).toBe("true");

    // 3. Members view: Coordinator + Active + Standing By + collapsed Retired + click opens Subagent
    await act(async () => {
      tabs[2]!.click(); // Members
    });
    expect(container.querySelector('[data-testid="swarm-view-members"]')).not.toBeNull();
    expect(container.querySelector('[data-group="active"]')?.textContent).toContain("@swarm-ui");
    expect(container.querySelector('[data-group="active"]')?.textContent).toContain(
      "Editing SwarmPanel.tsx",
    );
    expect(container.querySelector('[data-group="standing-by"]')?.textContent).toContain("@monitor");
    const retiredDetails = container.querySelector<HTMLDetailsElement>(
      'details[data-group="retired"]',
    );
    expect(retiredDetails).not.toBeNull();
    expect(retiredDetails?.open).toBe(false);

    // Clicking active worker with toolCallId opens its SubagentTabPanel
    const uiCard = container.querySelector<HTMLButtonElement>(
      '[data-member-name="swarm-ui"]',
    );
    await act(async () => {
      uiCard?.click();
    });
    const scopeTabs = getInspectorScopeTabs("comp-swarm", "antigravity:sess-swarm-1");
    expect(scopeTabs.activeId).toBe("subagent:tc-swarm-ui");

    // 4. Graph view: Hive -> Mentions -> toggles -> hover -> scrubber -> Export SVG toast
    await act(async () => {
      tabs[3]!.click(); // Graph
    });
    expect(container.querySelector('[data-testid="swarm-view-graph"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="swarm-hive-svg"]')).not.toBeNull();

    // Step back with scrubber '<' button
    const prevBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Previous post"]',
    );
    await act(async () => {
      prevBtn?.click();
    });
    expect(container.querySelector(".ls-swarm-scrubber__meta")?.textContent).toContain(
      "4 / 5 posts",
    );

    // Jump to #1 with '|<' button
    const firstBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Jump to #1"]',
    );
    await act(async () => {
      firstBtn?.click();
    });
    expect(container.querySelector(".ls-swarm-scrubber__meta")?.textContent).toContain(
      "1 / 5 posts",
    );

    // Snap back to live head
    const liveSnap = container.querySelector<HTMLButtonElement>(".ls-swarm-live-snap");
    await act(async () => {
      liveSnap?.click();
    });
    expect(container.querySelector(".ls-swarm-scrubber__meta")?.textContent).toContain(
      "5 / 5 posts",
    );

    // Switch to Mentions SVG
    const mentionsBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".ls-swarm-mode-switch button"),
    ).find((b) => b.textContent === "Mentions");
    await act(async () => {
      mentionsBtn?.click();
    });
    const mentionsSvg = container.querySelector('[data-testid="swarm-mentions-svg"]');
    expect(mentionsSvg).not.toBeNull();
    const initialNodes = mentionsSvg!.querySelectorAll(".ls-swarm-node").length;
    expect(initialNodes).toBe(5);

    // Toggle Hide inactive -> drops retired members (5 -> 3)
    const hideInactiveSwitch = container.querySelector<HTMLInputElement>(
      'input[aria-label="Hide inactive"]',
    );
    await act(async () => {
      hideInactiveSwitch?.click();
    });
    expect(
      container.querySelectorAll('[data-testid="swarm-mentions-svg"] .ls-swarm-node'),
    ).toHaveLength(3);

    // Toggle Expand @all -> adds dashed viaAll edges
    const expandAllSwitch = container.querySelector<HTMLInputElement>(
      'input[aria-label="Expand @all"]',
    );
    await act(async () => {
      expandAllSwitch?.click();
    });
    expect(
      container.querySelectorAll('[data-testid="swarm-mentions-svg"] .ls-swarm-edge[data-via-all="true"]')
        .length,
    ).toBeGreaterThan(0);

    // Hovering a Mentions node highlights connected edges and dims unrelated edges
    const monitorNode = container.querySelector<SVGGElement>(
      '[data-testid="swarm-mentions-svg"] .ls-swarm-node[data-node-name="monitor"]',
    );
    expect(monitorNode).not.toBeNull();
    await act(async () => {
      monitorNode?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(
      container.querySelectorAll(
        '[data-testid="swarm-mentions-svg"] .ls-swarm-edge[data-highlighted="true"]',
      ).length,
    ).toBeGreaterThan(0);
    expect(
      container.querySelectorAll(
        '[data-testid="swarm-mentions-svg"] .ls-swarm-edge[data-dimmed="true"]',
      ).length,
    ).toBeGreaterThan(0);
    await act(async () => {
      monitorNode?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });

    // Export SVG fires toast
    const exportBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Export SVG"),
    );
    await act(async () => {
      exportBtn?.click();
    });
    expect(toastStore.getState().toasts.some((t) => t.message.includes("Exported Swarm SVG"))).toBe(
      true,
    );
  });

  it("loads all lazy screenshots cleanly even when discovery snapshot is immediately replaced by mount fetchSwarm", async () => {
    const shot1 = "/brain/verifier/shot-1.png";
    const shot2 = "/brain/verifier/shot-2.png";
    const multiShotSwarm = makeSampleSwarm({
      head: 2,
      posts: [
        {
          seq: 1,
          agent: "verifier",
          text: `Screenshot: ${shot1} | First capture\nScreenshot: ${shot2} | Second capture`,
          screenshots: [
            { seq: 1, agent: "verifier", path: shot1, caption: "First capture" },
            { seq: 1, agent: "verifier", path: shot2, caption: "Second capture" },
          ],
          time: "2026-12-24 20:10:00",
        },
      ],
    });

    // Seed discovery store BEFORE SwarmPanel mounts (the exact race that previously orphaned skeletons)
    const { updateSwarmDiscoverySnapshot } = await import(
      "../src/features/inspector/SwarmPanel"
    );
    updateSwarmDiscoverySnapshot("comp-swarm", "antigravity:sess-race", multiShotSwarm);

    let resolveMountFetch!: (value: MethodResult<"sessions.swarm">) => void;
    let resolveShot1!: (value: MethodResult<"sessions.swarm">) => void;
    let resolveShot2!: (value: MethodResult<"sessions.swarm">) => void;

    const rig = createMockSwarmRig({
      sessionId: "antigravity:sess-race",
      loadSwarmImpl: (_sid, opts) => {
        if (opts?.screenshotPath === shot1) {
          return new Promise((resolve) => {
            resolveShot1 = resolve;
          });
        }
        if (opts?.screenshotPath === shot2) {
          return new Promise((resolve) => {
            resolveShot2 = resolve;
          });
        }
        return new Promise((resolve) => {
          resolveMountFetch = resolve;
        });
      },
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <SwarmPanel
              computerKey="comp-swarm"
              sessionId="antigravity:sess-race"
              connection={rig.connection}
              online={true}
              active={true}
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });
    await flushMicrotasks(3);

    // Mount fetchSwarm resolves FIRST (replacing snapshot reference while shot1 is still in flight)
    await act(async () => {
      resolveMountFetch({ swarm: { ...multiShotSwarm, posts: [...multiShotSwarm.posts] } });
    });
    await flushMicrotasks(3);

    // Now shot1 resolves, then shot2 resolves — neither should be cancelled or stuck on Skeleton!
    await act(async () => {
      resolveShot1({
        swarm: { ...multiShotSwarm, sinceSeq: 2, posts: [] },
        screenshot: { mimeType: "image/png", dataUrl: TINY_PNG_DATA_URL },
      });
    });
    await flushMicrotasks(4);

    await act(async () => {
      resolveShot2({
        swarm: { ...multiShotSwarm, sinceSeq: 2, posts: [] },
        screenshot: { mimeType: "image/png", dataUrl: TINY_PNG_DATA_URL },
      });
    });
    await flushMicrotasks(4);

    const renderedThumbs = container.querySelectorAll(".ls-swarm-shot-card__thumb-btn img");
    expect(renderedThumbs).toHaveLength(2);
    expect(container.querySelectorAll(".ls-swarm-shot-card__skeleton")).toHaveLength(0);
  });

  it("expands RETIRED disclosure by default when all workers are retired", async () => {
    const allRetiredSwarm = makeSampleSwarm({
      live: false,
      members: [
        { name: "coordinator", role: "coordinator", state: "waiting", killed: false },
        { name: "worker-a", role: "worker", state: "killed", killed: true, task: "Task A" },
      ],
    });
    const rig = createMockSwarmRig({
      loadSwarmImpl: async () => ({ swarm: allRetiredSwarm }),
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <SwarmPanel
              computerKey="comp-swarm"
              sessionId="antigravity:sess-swarm-1"
              connection={rig.connection}
              online={true}
              active={true}
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });
    await flushMicrotasks(4);

    const membersTab = container.querySelectorAll<HTMLButtonElement>(
      '.ls-swarm-tablist [role="tab"]',
    )[2]!;
    await act(async () => {
      membersTab.click();
    });
    const retiredDetails = container.querySelector<HTMLDetailsElement>(
      'details[data-group="retired"]',
    );
    expect(retiredDetails?.open).toBe(true);
  });

  it("polls incrementally with afterSeq every 2000ms only when active, visible, and live", async () => {
    vi.useFakeTimers();
    let head = 2;
    const initial = makeSampleSwarm({
      live: true,
      head: 2,
      posts: makeSampleSwarm().posts.slice(0, 2),
    });

    const rig = createMockSwarmRig({
      loadSwarmImpl: async (_sid, opts) => {
        if (opts?.afterSeq && opts.afterSeq > 0) {
          head = 3;
          return {
            swarm: {
              ...initial,
              live: true,
              head: 3,
              sinceSeq: opts.afterSeq,
              posts: [makeSampleSwarm().posts[2]!],
            },
          };
        }
        return { swarm: initial };
      },
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <SwarmPanel
              computerKey="comp-swarm"
              sessionId="antigravity:sess-swarm-1"
              connection={rig.connection}
              online={true}
              active={true}
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });
    await flushMicrotasks(4);

    expect(rig.loadSwarmSpy).toHaveBeenCalledWith("antigravity:sess-swarm-1", {
      afterSeq: 0,
    });

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    await flushMicrotasks(4);

    expect(rig.loadSwarmSpy).toHaveBeenCalledWith("antigravity:sess-swarm-1", {
      afterSeq: 2,
    });
    expect(head).toBe(3);

    // Next tick uses updated head = 3
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    await flushMicrotasks(4);
    expect(rig.loadSwarmSpy).toHaveBeenCalledWith("antigravity:sess-swarm-1", {
      afterSeq: 3,
    });

    // Deactivating tab stops polling completely
    const callsBeforeInactive = rig.loadSwarmSpy.mock.calls.length;
    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <SwarmPanel
              computerKey="comp-swarm"
              sessionId="antigravity:sess-swarm-1"
              connection={rig.connection}
              online={true}
              active={false}
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(6000);
    });
    expect(rig.loadSwarmSpy.mock.calls.length).toBe(callsBeforeInactive);

    // Hidden document also suppresses polling even when active & live
    const visDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    try {
      await act(async () => {
        root.render(
          <I18nProvider>
            <DialogProvider>
              <SwarmPanel
                computerKey="comp-swarm"
                sessionId="antigravity:sess-swarm-1"
                connection={rig.connection}
                online={true}
                active={true}
              />
            </DialogProvider>
          </I18nProvider>,
        );
      });
      await flushMicrotasks(2);
      const callsWhileHidden = rig.loadSwarmSpy.mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(6000);
      });
      expect(rig.loadSwarmSpy.mock.calls.length).toBe(callsWhileHidden);
    } finally {
      if (visDesc) Object.defineProperty(document, "visibilityState", visDesc);
    }
  });

  it("auto-plays Graph timeline scrubber from #1 to head and pauses cleanly on demand", async () => {
    vi.useFakeTimers();
    const rig = createMockSwarmRig({
      loadSwarmImpl: async () => ({ swarm: makeSampleSwarm({ live: false }) }),
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <SwarmPanel
              computerKey="comp-swarm"
              sessionId="antigravity:sess-swarm-1"
              connection={rig.connection}
              online={true}
              active={true}
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });
    await flushMicrotasks(4);

    const graphTab = container.querySelectorAll<HTMLButtonElement>(
      '.ls-swarm-tablist [role="tab"]',
    )[3]!;
    await act(async () => {
      graphTab.click();
    });

    // Clicking Play while at head restarts from #1 and advances each step
    const playBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Play timeline"]',
    );
    expect(playBtn).not.toBeNull();
    await act(async () => {
      playBtn?.click();
    });
    expect(container.querySelector(".ls-swarm-scrubber__meta")?.textContent).toContain(
      "1 / 5 posts",
    );

    await act(async () => {
      vi.advanceTimersByTime(900);
    });
    expect(container.querySelector(".ls-swarm-scrubber__meta")?.textContent).toContain(
      "2 / 5 posts",
    );

    // Advance through remaining steps to head -> stops playing automatically
    await act(async () => {
      vi.advanceTimersByTime(3600);
    });
    expect(container.querySelector(".ls-swarm-scrubber__meta")?.textContent).toContain(
      "5 / 5 posts",
    );
    expect(
      container.querySelector('button[aria-label="Play timeline"]'),
    ).not.toBeNull();
  });

  it("handles RPC_METHOD_NOT_FOUND gracefully with empty state, hidden header button, and zero console errors", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const rig = createMockSwarmRig({
      computerKey: "comp-old-host",
      loadSwarmImpl: async () => {
        throw new RpcError(RPC_METHOD_NOT_FOUND, "Method not found");
      },
    });
    engine.state.setState({
      connection: rig.connection,
      computers: [rig.connection.computer],
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <SessionHeaderActions
              computerKey="comp-old-host"
              sessionId="antigravity:sess-swarm-1"
            />
            <SwarmPanel
              computerKey="comp-old-host"
              sessionId="antigravity:sess-swarm-1"
              connection={rig.connection}
              online={true}
              active={true}
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });
    await flushMicrotasks(5);

    // Header button is hidden on older hosts
    expect(container.querySelector('[data-testid="session-header-swarm-btn"]')).toBeNull();
    // SwarmPanel renders clean older-host empty state
    expect(container.textContent).toContain("Swarm Board Requires a Newer Host");
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("opens Swarm UI from Antigravity sidecar://swarm/swarm_board pill (not top-right header) with exact availability & toggle rules", async () => {
    clearParsedMarkdownForTests();
    const rig = createMockSwarmRig({
      computerKey: "comp-workbench",
      sessionId: "antigravity:sess-swarm-1",
      turnMode: "swarm",
    });
    engine.state.setState({
      connection: rig.connection,
      computers: [rig.connection.computer],
    });
    routerStore.setState({
      inspectorOpen: false,
      inspectorTab: "new-tab",
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <SessionHeaderActions
              computerKey="comp-workbench"
              sessionId="antigravity:sess-swarm-1"
            />
            <MarkdownView
              text={"Swarm workers briefed.\n\n[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)"}
              computerKey="comp-workbench"
              connection={rig.connection}
              sessionId="antigravity:sess-swarm-1"
              cwd="/Users/dev/project"
            />
            <SessionComposer
              connection={rig.connection}
              session={rig.store.getState().sessions["antigravity:sess-swarm-1"]!}
            />
            <InspectorWorkbench
              computerKey="comp-workbench"
              sessionId="antigravity:sess-swarm-1"
              cwd="/Users/dev/project"
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });
    await flushMicrotasks(6);

    // Top-right SessionHeaderActions must stay uncluttered (NO bloated Swarm button)
    expect(container.querySelector('[data-testid="session-header-swarm-btn"]')).toBeNull();

    // `auto_open=false` must NOT forcibly auto-open the Swarm pane on render
    expect(routerStore.getState().inspectorOpen).toBe(false);

    // Chat message renders clickable Antigravity sidecar pill
    const sidecarPill = container.querySelector<HTMLButtonElement>(
      '[data-testid="swarm-sidecar-pill"]',
    );
    expect(sidecarPill).not.toBeNull();
    expect(sidecarPill?.textContent).toContain("Open the Swarm UI");
    expect(sidecarPill?.getAttribute("data-live")).toBe("true");
    expect(sidecarPill?.getAttribute("aria-pressed")).toBe("false");

    // InspectorNewTabView also renders the Swarm tool card when a swarm exists
    expect(
      container.querySelector('[data-testid="inspector-newtab-swarm-card"]'),
    ).not.toBeNull();

    // Clicking the sidecar pill opens the Inspector & activates the flat swarm tab
    await act(async () => {
      sidecarPill?.click();
    });
    await flushMicrotasks(4);

    expect(routerStore.getState().inspectorOpen).toBe(true);
    expect(routerStore.getState().inspectorTab).toBe("swarm");
    expect(sidecarPill?.getAttribute("aria-pressed")).toBe("true");
    expect(
      container.querySelector('[data-testid="inspector-workbench"]')?.getAttribute(
        "data-active-tab",
      ),
    ).toBe("swarm");
    expect(container.querySelector('[data-testid="swarm-panel"]')).not.toBeNull();

    // Clicking the sidecar pill a second time toggles the Swarm pane closed (Antigravity behavior)
    await act(async () => {
      sidecarPill?.click();
    });
    await flushMicrotasks(3);
    expect(routerStore.getState().inspectorOpen).toBe(false);

    // Clicking the live `• Swarm` status pill above the composer also opens the Swarm tab
    const composerSwarmPill = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-swarm-pill"]',
    );
    expect(composerSwarmPill).not.toBeNull();
    await act(async () => {
      composerSwarmPill?.click();
    });
    await flushMicrotasks(4);
    expect(routerStore.getState().inspectorOpen).toBe(true);
    expect(routerStore.getState().inspectorTab).toBe("swarm");

    // Re-verify zh & ja locales inside SwarmPanel
    await act(async () => {
      setDesktopLocalePreference("zh");
    });
    await flushMicrotasks(2);
    expect(container.textContent).toContain("Swarm 协同");
    expect(container.textContent).toContain("留言板");

    await act(async () => {
      setDesktopLocalePreference("ja");
    });
    await flushMicrotasks(2);
    expect(container.textContent).toContain("ボード");
    expect(container.textContent).toContain("グラフ");

    // Ensure openInspectorTab keeps flat single swarm tab
    act(() => {
      openInspectorTab("comp-workbench", "antigravity:sess-swarm-1", {
        id: "swarm",
        kind: "swarm",
      });
    });
    const tabs = getInspectorScopeTabs("comp-workbench", "antigravity:sess-swarm-1").tabs;
    expect(tabs.filter((t) => t.kind === "swarm")).toHaveLength(1);
  });

  it("hides interactive sidecar Swarm pill when session has no swarm or host is outdated", async () => {
    clearParsedMarkdownForTests();
    const rig = createMockSwarmRig({
      computerKey: "comp-empty-swarm",
      sessionId: "antigravity:sess-no-swarm",
      loadSwarmImpl: async () => ({ swarm: null }),
    });
    engine.state.setState({
      connection: rig.connection,
      computers: [rig.connection.computer],
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <MarkdownView
              text="[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)"
              computerKey="comp-empty-swarm"
              connection={rig.connection}
              sessionId="antigravity:sess-no-swarm"
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });
    await flushMicrotasks(5);

    expect(container.querySelector('[data-testid="swarm-sidecar-pill"]')).toBeNull();
    expect(container.querySelector(".ls-sidecar-pill--unavailable")?.textContent).toBe(
      "Open the Swarm UI",
    );
  });
});
