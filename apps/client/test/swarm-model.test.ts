import { methods, type SwarmSnapshot } from "@linkshell/wire";
import { describe, expect, it } from "vitest";
import {
  buildMentionGraph,
  buildSwarmThreadGroups,
  computeHiveLayout,
  deriveSwarmAtSeq,
  extractSwarmScreenshots,
  flatTopHexHalfWidthAt,
  groupSwarmMembers,
  isSwarmUnsupportedError,
  mergeSwarmSnapshot,
  parseSwarmPostSegments,
  postMentionTargets,
  replaySwarmAtSeq,
  stripCodeSpans,
  SWARM_PROBE_AFTER_SEQ,
  visualTextWidth,
} from "../src/lib/swarm-model";

const sampleSnapshot: SwarmSnapshot = {
  swarmId: "swarm-1",
  title: "Mobile Swarm Polish",
  live: true,
  head: 5,
  sinceSeq: 0,
  plan: {
    goal: { title: "Ship mobile swarm board", line: "All 4 views + playback" },
    // Authentic Antigravity plan.json schema: Record<memberName, taskDescription>
    tasks: {
      "worker-a": "Build board list, rich post tokenizer, and inline screenshots",
      "worker-b": "Implement Hive honeycomb and Mentions network SVG views",
      "worker-old": "Audit legacy wire schema and verify backward compatibility",
      "worker-extra": "Run end-to-end QA pass across iOS and Android simulators",
    },
    // Authentic Antigravity plan.json schema: thread.tasks is memberName[]
    threads: [
      {
        id: "ui",
        title: "UI Implementation",
        goal: "Ship mobile overview, board, and graph views",
        tasks: ["worker-a", "worker-b", "worker-old"],
      },
    ],
  },
  members: [
    { name: "coordinator", role: "coordinator", state: "working", model: "claude-opus" },
    { name: "worker-a", role: "worker", state: "waiting", toolCallId: "call-a", task: "Build board list, rich post tokenizer, and inline screenshots" },
    { name: "worker-b", role: "worker", state: "working", toolCallId: "call-b", task: "Implement Hive honeycomb and Mentions network SVG views" },
    { name: "worker-old", role: "worker", state: "killed", killed: true, task: "Audit legacy wire schema and verify backward compatibility" },
    { name: "worker-extra", role: "worker", state: "working", toolCallId: "call-extra" },
  ],
  posts: [
    {
      seq: 1,
      agent: "coordinator",
      kind: "brief",
      text: "@worker-a build the board tab",
      mentions: ["worker-a"],
    },
    {
      seq: 2,
      agent: "coordinator",
      kind: "brief",
      text: "@worker-b build the graph tab",
      mentions: ["worker-b"],
    },
    {
      seq: 3,
      agent: "coordinator",
      text: "@all kickoff tracking #1",
      mentions: ["all"],
    },
    {
      seq: 4,
      agent: "worker-a",
      text: "@coordinator [done] overview ready, see #1 (contact a@b.com)",
      truncated: true,
      tags: ["done"],
      screenshots: [{ seq: 4, agent: "worker-a", path: "shots/overview.png", caption: "Overview mobile" }],
    },
    {
      seq: 5,
      agent: "worker-b",
      text: "@worker-a [stall] waiting on SVG bounds #4",
      tags: ["stall"],
    },
  ],
};

describe("swarm model helpers", () => {
  it("only classifies true method-not-found / unsupported host errors as unsupported (never not_found)", () => {
    expect(isSwarmUnsupportedError(new Error("Method not found: sessions.swarm"))).toBe(true);
    expect(isSwarmUnsupportedError({ code: -32601, message: "Method not found" })).toBe(true);
    expect(isSwarmUnsupportedError({ code: "method_not_found" })).toBe(true);
    expect(isSwarmUnsupportedError({ code: "host_outdated", message: "old host" })).toBe(true);
    expect(isSwarmUnsupportedError({ code: "not_supported" })).toBe(true);
    expect(isSwarmUnsupportedError({ data: { code: "not_supported" } })).toBe(true);

    // P1 regression: genuine missing-session `not_found` must NOT be misclassified as outdated host!
    expect(isSwarmUnsupportedError({ code: "not_found", message: "Session not found" })).toBe(false);
    expect(isSwarmUnsupportedError({ data: { code: "not_found" }, message: "sessions.swarm failed" })).toBe(false);
    expect(isSwarmUnsupportedError({ appCode: "not_found", message: "sessions.swarm: session missing" })).toBe(false);
    expect(isSwarmUnsupportedError(new Error("sessions.swarm: session not found"))).toBe(false);
    expect(isSwarmUnsupportedError(new Error("Network timeout"))).toBe(false);
  });

  it("merges incremental afterSeq polls while preserving already-expanded full posts", () => {
    const expanded = new Map([[4, { seq: 4, agent: "worker-a", text: "FULL TEXT FOR POST 4", truncated: false }]]);
    const incoming: SwarmSnapshot = {
      ...sampleSnapshot,
      head: 6,
      sinceSeq: 5,
      posts: [
        { seq: 4, agent: "worker-a", text: "short…", truncated: true },
        { seq: 6, agent: "coordinator", text: "@worker-b unblocked!" },
      ],
    };

    const merged = mergeSwarmSnapshot(sampleSnapshot, incoming, expanded);
    expect(merged?.head).toBe(6);
    expect(merged?.posts.map((p) => p.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(merged?.posts.find((p) => p.seq === 4)?.text).toBe("FULL TEXT FOR POST 4");
    expect(merged?.posts.find((p) => p.seq === 4)?.truncated).toBe(false);
    expect(mergeSwarmSnapshot(sampleSnapshot, null)).toBeNull();
  });

  it("extracts screenshots and derives authentic plan.tasks / plan.threads progress plus automatic Other thread", () => {
    expect(extractSwarmScreenshots(sampleSnapshot.posts)).toHaveLength(1);

    const groups = buildSwarmThreadGroups(sampleSnapshot, "Other");
    expect(groups.map((g) => g.id)).toEqual(["ui", "__other__"]);
    expect(groups[0]?.memberNames).toEqual(["worker-a", "worker-b", "worker-old"]);
    expect(groups[1]).toEqual({
      id: "__other__",
      title: "Other",
      isOther: true,
      memberNames: ["worker-extra"],
    });

    const derived = deriveSwarmAtSeq(sampleSnapshot, sampleSnapshot.head, "Other");
    const uiThread = derived.threads.find((t) => t.id === "ui")!;
    const otherThread = derived.threads.find((t) => t.id === "__other__")!;

    // worker-a posted [done], worker-old is killed => 2/3 done despite prose task descriptions!
    expect(uiThread.doneCount).toBe(2);
    expect(uiThread.totalCount).toBe(3);
    expect(uiThread.activeCount).toBe(1);
    expect(uiThread.status).toBe("active");
    expect(uiThread.members.find((m) => m.name === "worker-a")?.done).toBe(true);
    expect(uiThread.members.find((m) => m.name === "worker-b")?.active).toBe(true);
    expect(uiThread.members.find((m) => m.name === "worker-old")?.retired).toBe(true);
    expect(uiThread.members.find((m) => m.name === "worker-a")?.task).toContain("Build board list");

    // Unassigned worker-extra is grouped into Other and inherits prose task from plan.tasks.
    expect(otherThread.isOther).toBe(true);
    expect(otherThread.doneCount).toBe(0);
    expect(otherThread.totalCount).toBe(1);
    expect(otherThread.members[0]?.task).toContain("Run end-to-end QA pass");

    // Overall worker counts exclude coordinator: 2 done / 4 total workers.
    expect(derived.doneWorkers).toBe(2);
    expect(derived.totalWorkers).toBe(4);
  });

  it("resets done status when a worker receives a newer brief after an earlier [done] post", () => {
    const rebriefed: SwarmSnapshot = {
      ...sampleSnapshot,
      head: 7,
      posts: [
        ...sampleSnapshot.posts,
        { seq: 6, agent: "coordinator", kind: "brief", text: "@worker-a follow-up fix", mentions: ["worker-a"] },
      ],
    };
    const at6 = deriveSwarmAtSeq(rebriefed, 6);
    expect(at6.memberByName.get("worker-a")?.done).toBe(false);

    const completed: SwarmSnapshot = {
      ...rebriefed,
      posts: [
        ...rebriefed.posts,
        { seq: 7, agent: "worker-a", text: "@coordinator [done] follow-up fixed", tags: ["done"] },
      ],
    };
    const at7 = deriveSwarmAtSeq(completed, 7);
    expect(at7.memberByName.get("worker-a")?.done).toBe(true);
  });

  it("groups members into Coordinator, Active, Standing By, and Retired", () => {
    const grouped = groupSwarmMembers(sampleSnapshot.members);
    expect(grouped.coordinators.map((m) => m.name)).toEqual(["coordinator"]);
    expect(grouped.active.map((m) => m.name)).toEqual(["worker-b", "worker-extra"]);
    expect(grouped.standingBy.map((m) => m.name)).toEqual(["worker-a"]);
    expect(grouped.retired.map((m) => m.name)).toEqual(["worker-old"]);
  });

  it("strips fenced code blocks and inline code spans before scanning @mentions, [tags], and #seq", () => {
    const text = [
      "@coordinator [done] fixed #1 (contact a@b.com and @linkshell/client)",
      "Check `@fake-inline` and `#99` and `[done]` in inline code.",
      "```ts",
      "// @fake-fenced #88 [stall]",
      "const pkg = '@ghost';",
      "```",
      "~~~md",
      "@tilde-ghost #77",
      "~~~",
      "Real follow-up for @worker-b on #2",
    ].join("\n");

    const segments = parseSwarmPostSegments(text);
    // Display text must stay 100% lossless.
    expect(segments.map((s) => s.text).join("")).toBe(text);
    expect(segments.filter((s) => s.kind === "mention").map((s) => s.target)).toEqual(["coordinator", "worker-b"]);
    expect(segments.filter((s) => s.kind === "tag").map((s) => s.tag)).toEqual(["done"]);
    expect(segments.filter((s) => s.kind === "seq").map((s) => s.seq)).toEqual([1, 2]);

    const targets = postMentionTargets({ seq: 10, agent: "worker-a", text });
    expect(targets).toEqual(["coordinator", "worker-b"]);

    // Code-only [done] must NOT mark a worker done.
    const codeOnlySnapshot: SwarmSnapshot = {
      swarmId: "swarm-code",
      live: true,
      head: 1,
      sinceSeq: 0,
      members: [
        { name: "coordinator", role: "coordinator", state: "working" },
        { name: "worker-x", role: "worker", state: "working" },
      ],
      posts: [
        {
          seq: 1,
          agent: "worker-x",
          text: "Remember to prefix posts with `[done]` and ping `@coordinator` via `#1`:\n```\n@coordinator [done]\n```",
        },
      ],
    };
    const derived = deriveSwarmAtSeq(codeOnlySnapshot, 1);
    expect(derived.memberByName.get("worker-x")?.done).toBe(false);
    expect(derived.edges).toEqual([]);
    expect(stripCodeSpans("hello `@a` world")).not.toContain("@a");
  });

  it("lays out Hive honeycomb with zero hex overlap and zero label overflow at 328px phone width", () => {
    const manyThreadsSnapshot: SwarmSnapshot = {
      swarmId: "swarm-dense",
      title: "Dense Mobile Release Swarm",
      live: true,
      head: 2,
      sinceSeq: 0,
      plan: {
        goal: { title: "Release 2.4.10" },
        tasks: {},
        threads: [
          { id: "t1", title: "Mobile UI Polish", tasks: ["mobile-swarm-fix-long-name", "ios-layout-verifier", "android-drag-fix"] },
          { id: "t2", title: "Desktop Inspector", tasks: ["desktop-svg-author", "desktop-css-tweaker"] },
          { id: "t3", title: "Host Daemon", tasks: ["host-acp-driver", "host-rpc-tester", "host-sqlite-migrator", "host-metrics-check"] },
          { id: "t4", title: "Gateway Relay", tasks: ["gateway-turn-check"] },
          { id: "t5", title: "中文协作主线标题很长", tasks: ["前端性能优化工程师", "移动端交互验收专员", "构建发布管家"] },
          { id: "t6", title: "Docs & Site", tasks: ["site-builder-worker", "changelog-writer"] },
        ],
      },
      members: [
        { name: "coordinator", role: "coordinator", state: "working" },
        { name: "mobile-swarm-fix-long-name", role: "worker", state: "working" },
        { name: "ios-layout-verifier", role: "worker", state: "waiting" },
        { name: "android-drag-fix", role: "worker", state: "working" },
        { name: "desktop-svg-author", role: "worker", state: "working" },
        { name: "desktop-css-tweaker", role: "worker", state: "waiting" },
        { name: "host-acp-driver", role: "worker", state: "working" },
        { name: "host-rpc-tester", role: "worker", state: "waiting" },
        { name: "host-sqlite-migrator", role: "worker", state: "killed", killed: true },
        { name: "host-metrics-check", role: "worker", state: "working" },
        { name: "gateway-turn-check", role: "worker", state: "working" },
        { name: "前端性能优化工程师", role: "worker", state: "working" },
        { name: "移动端交互验收专员", role: "worker", state: "waiting" },
        { name: "构建发布管家", role: "worker", state: "working" },
        { name: "site-builder-worker", role: "worker", state: "working" },
        { name: "changelog-writer", role: "worker", state: "waiting" },
        { name: "unassigned-monitor", role: "worker", state: "waiting" },
      ],
      posts: [
        { seq: 1, agent: "coordinator", text: "@all start release checks", mentions: ["all"] },
        { seq: 2, agent: "ios-layout-verifier", text: "@coordinator [done] verified", tags: ["done"] },
      ],
    };

    const derived = deriveSwarmAtSeq(manyThreadsSnapshot, 2, "Other");
    for (const width of [328, 375, 390, 680]) {
      const hive = computeHiveLayout(derived, { width, maxHeight: 400, coordinatorLabel: "Coordinator" });
      // Center coordinator + 6 plan threads + 1 Other thread = 8 hexes
      expect(hive.cells[0]?.kind).toBe("coordinator");
      expect(hive.cells[0]?.q).toBe(0);
      expect(hive.cells[0]?.r).toBe(0);
      expect(hive.cells).toHaveLength(8);
      expect(hive.gap).toBeGreaterThan(0);

      // Invariant 1: No two hex cells overlap (center distance strictly > 2 * apothem).
      const minAllowedDist = hive.hexRadius * Math.sqrt(3);
      for (let i = 0; i < hive.cells.length; i += 1) {
        for (let j = i + 1; j < hive.cells.length; j += 1) {
          const a = hive.cells[i]!;
          const b = hive.cells[j]!;
          const dist = Math.hypot(a.cx - b.cx, a.cy - b.cy);
          expect(dist).toBeGreaterThan(minAllowedDist);
        }
      }

      // Invariant 2: Every member label fits strictly inside its hex border and never collides with a row neighbor.
      for (const cell of hive.cells) {
        if (cell.kind === "thread" && cell.members.length === 3) {
          // 3 members must use 2 + 1 multi-row layout (two distinct y coordinates).
          const distinctYs = new Set(cell.members.map((m) => Math.round(m.y)));
          expect(distinctYs.size).toBe(2);
        }
        for (const slot of cell.members) {
          const estW = visualTextWidth(slot.shortLabel) * slot.labelFontSize * 0.62;
          const halfHexW = flatTopHexHalfWidthAt(cell.radius, slot.labelY - cell.cy);
          expect(Math.abs(slot.x - cell.cx) + estW / 2).toBeLessThanOrEqual(halfHexW + 0.5);
        }
        for (let i = 0; i < cell.members.length; i += 1) {
          for (let j = i + 1; j < cell.members.length; j += 1) {
            const a = cell.members[i]!;
            const b = cell.members[j]!;
            if (Math.abs(a.labelY - b.labelY) < 4) {
              const estA = visualTextWidth(a.shortLabel) * a.labelFontSize * 0.62;
              const estB = visualTextWidth(b.shortLabel) * b.labelFontSize * 0.62;
              expect(Math.abs(a.x - b.x)).toBeGreaterThan((estA + estB) / 2);
            }
          }
        }
      }
    }
  });

  it("builds Mentions pill graph with zero label overflow and cleanly separated direct vs viaAll edges", () => {
    const compactGraph = buildMentionGraph(sampleSnapshot, {
      width: 328,
      height: 306,
      hideInactive: true,
      expandAll: false,
      upToSeq: 5,
    });
    expect(compactGraph.nodes.map((n) => n.member.name)).not.toContain("worker-old");
    expect(compactGraph.edges.every((e) => !e.viaAll)).toBe(true);
    expect(compactGraph.edges.map((e) => e.key)).toEqual([
      "coordinator->worker-a",
      "coordinator->worker-b",
      "worker-a->coordinator",
      "worker-b->worker-a",
    ]);

    // When expandAll is enabled, coordinator->worker-a has BOTH a direct edge and a separate viaAll edge!
    const expandedGraph = buildMentionGraph(sampleSnapshot, {
      width: 328,
      height: 306,
      hideInactive: true,
      expandAll: true,
      upToSeq: 5,
    });
    const directEdge = expandedGraph.edges.find((e) => e.key === "coordinator->worker-a");
    const viaAllEdge = expandedGraph.edges.find((e) => e.key === "coordinator->worker-a:all");
    expect(directEdge).toBeDefined();
    expect(viaAllEdge).toBeDefined();
    expect(directEdge!.viaAll).toBe(false);
    expect(viaAllEdge!.viaAll).toBe(true);
    // Sibling direct and viaAll [count] badge coordinates are cleanly separated.
    expect(Math.hypot(directEdge!.labelX - viaAllEdge!.labelX, directEdge!.labelY - viaAllEdge!.labelY)).toBeGreaterThan(14);

    // Every pill node stays strictly inside the canvas and its label fits inside pill width.
    for (const node of expandedGraph.nodes) {
      const estLabelW = visualTextWidth(node.label) * node.fontSize * 0.62;
      expect(16 + estLabelW).toBeLessThanOrEqual(node.width);
      expect(node.x - node.width / 2).toBeGreaterThanOrEqual(0);
      expect(node.x + node.width / 2).toBeLessThanOrEqual(328);
      expect(node.y - node.height / 2).toBeGreaterThanOrEqual(0);
      expect(node.y + node.height / 2).toBeLessThanOrEqual(306);
    }

    // Dense 12-member mention graph at 328px still keeps all labels inside pills and inside viewport.
    const denseMembers = [
      { name: "coordinator", role: "coordinator" as const, state: "working" as const },
      ...Array.from({ length: 11 }, (_, i) => ({
        name: `long-worker-agent-${i + 1}`,
        role: "worker" as const,
        state: "working" as const,
      })),
    ];
    const denseGraph = buildMentionGraph(
      {
        swarmId: "swarm-12",
        live: true,
        head: 1,
        sinceSeq: 0,
        members: denseMembers,
        posts: [{ seq: 1, agent: "coordinator", text: "@all go", mentions: ["all"] }],
      },
      { width: 328, height: 306, hideInactive: false, expandAll: true, upToSeq: 1 },
    );
    expect(denseGraph.nodes).toHaveLength(12);
    for (const node of denseGraph.nodes) {
      const estLabelW = visualTextWidth(node.label) * node.fontSize * 0.62;
      expect(16 + estLabelW).toBeLessThanOrEqual(node.width);
      expect(node.x - node.width / 2).toBeGreaterThanOrEqual(0);
      expect(node.x + node.width / 2).toBeLessThanOrEqual(328);
      expect(node.y - node.height / 2).toBeGreaterThanOrEqual(0);
      expect(node.y + node.height / 2).toBeLessThanOrEqual(306);
    }
  });

  it("uses a valid wire-schema afterSeq sentinel for lightweight swarm probes", () => {
    const parsed = methods["sessions.swarm"].params.safeParse({
      sessionId: "antigravity:test",
      afterSeq: SWARM_PROBE_AFTER_SEQ,
    });
    expect(parsed.success).toBe(true);
    expect(SWARM_PROBE_AFTER_SEQ).toBeGreaterThan(1_000_000);
  });

  it("replays timeline state at any seq cleanly", () => {
    const frame4 = replaySwarmAtSeq(sampleSnapshot, 4);
    expect(frame4.seq).toBe(4);
    expect(frame4.speaker).toBe("worker-a");
    expect(frame4.mentions.has("coordinator")).toBe(true);
  });
});
