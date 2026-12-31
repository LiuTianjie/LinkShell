import { describe, expect, it } from "vitest";
import {
  applyUpdate,
  describeFailures,
  describeSteps,
  describeTurnWork,
  emptyView,
  foldStepRuns,
  foldTurnTimeline,
  isStep,
  MIN_FOLD,
  tallySteps,
  cardsAtTurnEnd,
  canReplayWidget,
  mcpTranscriptWidget,
  toolOutput,
  transcriptDocument,
  transcriptDocuments,
  transcriptDocumentBase,
  documentSections,
  sectionQuote,
  transcriptAdapter,
  transcriptParts,
  type Step,
  type TimelineItem,
} from "../src/index.js";

type Tool = Extract<TimelineItem, { kind: "tool" }>;
let next = 0;
const tool = (patch: Partial<Tool>): Tool => ({
  kind: "tool",
  id: `t${next++}`,
  title: "Tool",
  toolKind: "other",
  status: "completed",
  content: [],
  output: "",
  ts: 0,
  ...patch,
});
const read = (path: string) => tool({ title: `Read ${path.split("/").pop()}`, toolKind: "read", rawInput: { file_path: path } });
const edit = (path: string, oldText = "a\nb", newText = "a\nc\nd") => tool({ title: `Edit ${path}`, toolKind: "edit", rawInput: { file_path: path }, content: [{ type: "diff", path, oldText, newText }] });
const write = (path: string) => tool({ title: `Write ${path}`, toolKind: "edit", content: [{ type: "diff", path, oldText: null, newText: "x\ny" }] });
const bash = (command: string, patch: Partial<Tool> = {}) => tool({ title: command, toolKind: "execute", rawInput: { command }, ...patch });
const grep = (pattern: string) => tool({ title: `Search “${pattern}”`, toolKind: "search", name: "Grep", rawInput: { pattern } });
const sentence = (steps: Step[]) => describeSteps(tallySteps(steps));

describe("the summary of a run of steps", () => {
  it("names each kind of work in the order it first happened, unclassified last", () => {
    expect(sentence([edit("/w/a.ts"), bash("ls"), edit("/w/b.ts"), read("/w/c.ts"), bash("pwd")])).toBe("已编辑 2 个文件，已运行 2 个命令，已读取 1 个文件");
    expect(sentence([tool({ title: "custom" }), bash("ls"), bash("pwd")])).toBe("已运行 2 个命令，已使用 1 个工具");
  });

  it("counts files once however often they were touched", () => {
    expect(sentence([read("/w/a.ts"), read("/w/a.ts"), read("/w/b.ts"), bash("ls")])).toBe("已读取 2 个文件，已运行 1 个命令");
  });

  it("names the file when every file step was about the same one, verbs in order", () => {
    expect(sentence([edit("/w/foo.ts"), read("/w/foo.ts")])).toBe("已编辑并读取 foo.ts");
    expect(sentence([read("/w/foo.ts"), bash("npm test"), read("/w/foo.ts")])).toBe("已读取 foo.ts，已运行 1 个命令");
    expect(sentence([write("/w/new.ts"), edit("/w/new.ts")])).toBe("已创建并编辑 new.ts");
  });

  it("shows three parts and counts the rest once there are five or more", () => {
    const steps = [edit("/w/a.ts"), edit("/w/b.ts"), ...Array.from({ length: 11 }, (_, i) => bash(`echo ${i}`)), read("/w/c.ts"), read("/w/d.ts"), read("/w/e.ts"), grep("x"), grep("y"), tool({ toolKind: "fetch", title: "Fetch", rawInput: { url: "https://a.dev/x" } })];
    expect(sentence(steps)).toBe("已编辑 2 个文件，已运行 11 个命令，已读取 3 个文件，以及另外 3 项操作");
    // Four parts still all show.
    expect(sentence([edit("/w/a.ts"), bash("ls"), read("/w/c.ts"), grep("x")])).toBe("已编辑 1 个文件，已运行 1 个命令，已读取 1 个文件，已搜索代码");
  });

  it("words searches, the web, agents and sessions as the Claude app does", () => {
    expect(sentence([grep("a"), tool({ title: "Find *.ts", toolKind: "search", name: "Glob", rawInput: { pattern: "*.ts" } })])).toBe("已搜索代码，已搜索文件");
    const web = (query: string) => tool({ title: `Search web: ${query}`, toolKind: "fetch", detail: { type: "web_search", query } });
    expect(sentence([web("a"), web("b")])).toBe("已搜索网页 2 次");
    expect(sentence([web("a"), bash("ls")])).toBe("已搜索网页，已运行 1 个命令");
    const agent = tool({ title: "Agent: x", detail: { type: "subagent", action: "spawn", task: "x", state: "completed" } });
    const session = tool({ title: "ccd_session · start_session", detail: { type: "mcp", server: "ccd_session", tool: "start_session" }, rawInput: { title: "T" } });
    expect(sentence([agent, session])).toBe("已运行 1 个智能体，已启动 1 个会话");
  });

  it("says how many failed or were stopped", () => {
    const t = tallySteps([bash("false", { status: "failed" }), bash("x", { status: "failed", output: "The user doesn't want to proceed with this tool use." }), bash("ls")]);
    expect(describeFailures(t)).toBe("（1 次工具未成功，1 项已停止）");
    expect(describeFailures(tallySteps([bash("ls"), bash("pwd")]))).toBeUndefined();
    // A command that worked and printed those words (a log it read) was neither stopped nor declined.
    expect(describeFailures(tallySteps([bash("grep -r rejected logs", { output: "app.log: The user rejected the change; interrupted by user" })]))).toBeUndefined();
  });

  it("counts lines changed the way the opened diff shows them", () => {
    const t = tallySteps([edit("/w/a.ts", "a\nb\n", "a\nc\nd\n"), write("/w/n.ts")]);
    expect({ added: t.added, removed: t.removed }).toEqual({ added: 4, removed: 1 });
  });
});

describe("folding", () => {
  it("folds two finished steps or more; one stays a plain row", () => {
    expect(MIN_FOLD).toBe(2);
    const one = foldStepRuns([bash("ls")], new Set());
    expect(one.map((row) => row.type)).toEqual(["item"]);
    const two = foldStepRuns([bash("ls"), read("/w/a")], new Set());
    expect(two.map((row) => row.type)).toEqual(["steps"]);
  });

  it("keeps a session it started or proposed as a card of its own", () => {
    const proposed = tool({ title: "ccd_session · start_session", detail: { type: "mcp", server: "ccd_session", tool: "start_session" }, rawInput: { title: "Docs only" }, status: "completed" });
    expect(isStep(proposed)).toBe(false);
    const rows = foldStepRuns([bash("ls"), read("/w/a"), proposed], new Set());
    expect(rows.map((row) => row.type)).toEqual(["steps", "item"]);
  });

  it("lets finished sub-agents join the run, and keeps a working one out", () => {
    const done = tool({ detail: { type: "subagent", action: "spawn", task: "x", state: "completed" }, status: "completed" });
    expect(isStep(done)).toBe(true);
    // A launch that returned without an outcome may still be working.
    const launched = tool({ detail: { type: "subagent", action: "spawn", task: "x" }, status: "completed" });
    expect(isStep(launched)).toBe(false);
    const rows = foldStepRuns([bash("ls"), done, read("/w/a")], new Set());
    expect(rows.map((row) => row.type)).toEqual(["steps"]);
  });

  it("leaves thinking out of the conversation: no row, not counted, no split", () => {
    const thought = (streaming: boolean): TimelineItem => ({ kind: "thought", id: `th${next++}`, text: "**Plan**", streaming, ts: 0 });
    const rows = foldStepRuns([bash("ls"), thought(false), bash("pwd"), thought(true)], new Set());
    expect(rows.map((row) => (row.type === "steps" ? `steps:${row.steps.length}` : row.item.kind))).toEqual(["steps:2"]);
    expect(describeSteps(tallySteps((rows[0] as { steps: Step[] }).steps))).toBe("已运行 2 个命令");
  });

  it("leaves the plan's own calls out without splitting the run, and stops at dividers", () => {
    const plan = tool({ detail: { type: "mcp", server: "ccd_turn", tool: "update_plan" } });
    const compacted = tool({ toolKind: "think", detail: { type: "compaction" } });
    const rows = foldStepRuns([bash("ls"), plan, bash("pwd"), compacted, bash("a"), bash("b")], new Set());
    expect(rows.map((row) => (row.type === "steps" ? `steps:${row.steps.length}` : row.item.kind))).toEqual(["steps:2", "tool", "steps:2"]);
  });

  it("folds image-file reads into step runs while keeping generated images visible", () => {
    const viewImage = tool({
      title: "View chart.png",
      toolKind: "read",
      rawInput: { path: "/w/chart.png" },
      content: [{ type: "content", content: { type: "image", mimeType: "image/png", uri: "/w/chart.png" } }],
    });
    const genImage = tool({
      title: "Generate image",
      toolKind: "other",
      detail: { type: "image_generation", prompt: "cat" },
      content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: "abc" } }],
    });
    expect(isStep(viewImage)).toBe(true);
    expect(isStep(genImage)).toBe(false);
    const rows = foldStepRuns([bash("ls"), viewImage, bash("pwd"), genImage], new Set());
    expect(rows.map((row) => (row.type === "steps" ? `steps:${row.steps.length}` : row.item.id))).toEqual(["steps:3", genImage.id]);
  });
});

describe("finished-turn work folding across all agents", () => {
  const user = (id: string, text: string, ts = 1000): TimelineItem => ({
    kind: "user",
    id,
    blocks: [{ type: "text", text }],
    ts,
  });
  const agent = (id: string, text: string, ts = 1000, streaming = false): TimelineItem => ({
    kind: "agent",
    id,
    text,
    streaming,
    ts,
  });

  it("collapses intermediate commentaries and tool calls before the final answer into one work row with duration", () => {
    const t0 = 1_700_000_000_000;
    const tEnd = t0 + (13 * 60 + 52) * 1000;
    const items: TimelineItem[] = [
      user("u1", "分析两区收益", t0),
      agent("c1", "我会分两步看", t0),
      bash("cmd1", { ts: t0 }),
      bash("cmd2", { ts: t0 }),
      agent("c2", "画像代码里...", t0),
      tool({
        title: "View chart.png",
        toolKind: "read",
        rawInput: { path: "/w/chart.png" },
        content: [{ type: "content", content: { type: "image", mimeType: "image/png", uri: "/w/chart.png" } }],
        ts: t0,
      }),
      bash("cmd3", { ts: t0 }),
      agent("final", "你的假设在排位局数上部分成立", tEnd),
    ];

    const collapsed = foldTurnTimeline(items, new Set(), { turnActive: false });
    expect(collapsed.map((r) => (r.type === "item" ? r.item.id : r.type))).toEqual(["u1", "work", "final"]);
    const work = collapsed[1]!;
    expect(work.type).toBe("work");
    if (work.type === "work") {
      expect(work.steps).toHaveLength(4);
      expect(work.durationMs).toBe((13 * 60 + 52) * 1000);
      expect(describeTurnWork(work.steps, work.durationMs).label).toBe("用时 13 分 52 秒");

      // Opening the work row reveals commentaries + folded inner step runs as nested rows.
      const expanded = foldTurnTimeline(items, new Set([work.key]), { turnActive: false });
      expect(expanded.map((r) => (r.type === "item" ? `${r.nested ? "n:" : ""}${r.item.id}` : `${"nested" in r && r.nested ? "n:" : ""}${r.type}`))).toEqual([
        "u1",
        "work",
        "n:c1",
        "n:steps",
        "n:c2",
        "n:steps",
        "final",
      ]);
    }
  });

  it("expands small tool-only work blocks directly in one click", () => {
    const t0 = 1_700_000_000_000;
    const t1 = bash("ls", { ts: t0 });
    const t2 = edit("/w/a.ts");
    const items: TimelineItem[] = [user("u1", "改一下", t0), t1, { ...t2, ts: t0 }, agent("a1", "改好了", t0 + 8000)];
    const collapsed = foldTurnTimeline(items, new Set(), { turnActive: false });
    expect(collapsed.map((r) => r.type)).toEqual(["item", "work", "item"]);
    const workKey = collapsed[1]!.type === "work" ? collapsed[1]!.key : "";
    const expanded = foldTurnTimeline(items, new Set([workKey]), { turnActive: false });
    expect(expanded.map((r) => (r.type === "item" ? `${r.nested ? "n:" : ""}${r.item.id}` : r.type))).toEqual([
      "u1",
      "work",
      `n:${t1.id}`,
      `n:${t2.id}`,
      "a1",
    ]);
  });

  it("keeps live running turns unfolded while collapsing earlier finished turns", () => {
    const t0 = 1_700_000_000_000;
    const items: TimelineItem[] = [
      user("u1", "第一问", t0),
      bash("ls", { ts: t0 }),
      agent("a1", "第一答", t0 + 5000),
      user("u2", "第二问", t0 + 10000),
      agent("c2", "正在查...", t0 + 10000),
      bash("pwd", { ts: t0 + 11000, status: "in_progress" }),
    ];
    const rows = foldTurnTimeline(items, new Set(), { turnActive: true });
    expect(rows.map((r) => (r.type === "item" ? r.item.id : r.type))).toEqual(["u1", "work", "a1", "u2", "c2", items[5]!.id]);
  });

  it("never hides errors, generated images, or turns without a concluding reply", () => {
    const t0 = 1_700_000_000_000;
    const err: TimelineItem = { kind: "error", id: "e1", code: "rate_limit", message: "limit", ts: t0 };
    const gen = tool({
      id: "gen1",
      title: "Generate image",
      toolKind: "other",
      detail: { type: "image_generation", prompt: "cat" },
      content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: "abc" } }],
      ts: t0,
    });
    const withBarriers = foldTurnTimeline(
      [user("u1", "画一只猫", t0), bash("ls", { ts: t0 }), err, gen, agent("a1", "画好了", t0 + 4000)],
      new Set(),
      { turnActive: false },
    );
    expect(withBarriers.map((r) => (r.type === "item" ? r.item.id : r.type))).toEqual(["u1", "work", "e1", "gen1", "a1"]);

    // Turn ended with tools only and no final reply: never swallow into an empty work block.
    const noReply = foldTurnTimeline([user("u2", "跑一下", t0), bash("ls", { ts: t0 })], new Set(), { turnActive: false });
    expect(noReply.map((r) => r.type)).toEqual(["item", "item"]);

    // Pure Q&A with no tools: never creates an empty work row.
    const pureChat = foldTurnTimeline([user("u3", "你好", t0), agent("a3", "你好！", t0 + 3000)], new Set(), { turnActive: false });
    expect(pureChat.map((r) => (r.type === "item" ? r.item.id : r.type))).toEqual(["u3", "a3"]);
  });

  it("records turnDurations from ls_turn started/ended in SessionView and falls back to step summary when duration is missing", () => {
    let view = emptyView("claude:s1");
    view = applyUpdate(view, { sessionUpdate: "ls_turn", state: "started", turnId: "t1" }, 10_000, "1");
    view = applyUpdate(view, { sessionUpdate: "tool_call", toolCallId: "c1", title: "ls", kind: "execute", status: "completed" }, 11_000, "2");
    view = applyUpdate(view, { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Done" } }, 42_000, "3");
    view = applyUpdate(view, { sessionUpdate: "ls_turn", state: "ended", turnId: "t1", stopReason: "end_turn" }, 45_000, "4");
    expect(view.turnDurations?.m1).toBe(35_000);

    const rows = foldTurnTimeline(view.items, new Set(), {
      turnBreaks: view.turnBreaks,
      turnDurations: view.turnDurations,
      turnActive: view.turnActive,
    });
    expect(rows.map((r) => r.type)).toEqual(["work", "item"]);
    if (rows[0]!.type === "work") {
      expect(rows[0]!.durationMs).toBe(35_000);
      expect(describeTurnWork(rows[0]!.steps, rows[0]!.durationMs).label).toBe("用时 35 秒");
    }

    // Missing duration degrades cleanly to action summary.
    expect(describeTurnWork([bash("ls"), read("/w/a.ts")], undefined).label).toBe("已运行 1 个命令，已读取 a.ts");
  });

  it("matches Codex native turn folding: drops historical aborted stream drafts, folds pre-final unphased messages, and preserves partial_answer and interrupted turns", () => {
    // 1. Historical event log with an uncommitted aborted draft (`...所以我对这轮实验的结论是：**针对`) before the real final reply.
    let view = emptyView("codex:s1");
    view = applyUpdate(view, { sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: "验证结论" } }, 1000, "1");
    view = applyUpdate(view, { sessionUpdate: "ls_turn", state: "started", turnId: "t1" }, 1000, "2");
    view = applyUpdate(view, { sessionUpdate: "agent_message_chunk", messageId: "c-unphased", content: { type: "text", text: "我先跑两组消融对照。" } }, 1200, "3");
    view = applyUpdate(view, { sessionUpdate: "ls_message_done", messageId: "c-unphased", role: "agent" }, 1300, "4");
    view = applyUpdate(view, { sessionUpdate: "tool_call", toolCallId: "cmd1", title: "python train.py", kind: "execute", status: "completed" }, 2000, "5");
    view = applyUpdate(view, { sessionUpdate: "agent_message_chunk", messageId: "p1", phase: "partial_answer", content: { type: "text", text: "第一组结果已产出。" } }, 2500, "6");
    view = applyUpdate(view, { sessionUpdate: "ls_message_done", messageId: "p1", role: "agent", phase: "partial_answer" }, 2600, "7");
    view = applyUpdate(view, { sessionUpdate: "agent_message_chunk", messageId: "m-aborted", content: { type: "text", text: "所以我对这轮实验的结论是：**针对" } }, 3000, "8");
    // Stream aborted and restarted under a new messageId without `ls_message_done` for `m-aborted`:
    view = applyUpdate(view, { sessionUpdate: "agent_message_chunk", messageId: "m-final", phase: "final_answer", content: { type: "text", text: "对，推荐的单人 windows_activity 和队伍 context_mean 都完全移除了 Transformer。" } }, 4000, "9");
    view = applyUpdate(view, { sessionUpdate: "ls_message_done", messageId: "m-final", role: "agent", phase: "final_answer" }, 4500, "10");
    view = applyUpdate(view, { sessionUpdate: "ls_turn", state: "ended", turnId: "t1", stopReason: "end_turn" }, 5000, "11");

    const rows = foldTurnTimeline(view.items, new Set(), {
      agent: "codex",
      turnBreaks: view.turnBreaks,
      turnDurations: view.turnDurations,
      turnActive: view.turnActive,
    });
    // `c-unphased` + `cmd1` fold into `work`; `p1` (`partial_answer`) stays visible; `m-aborted` is dropped; `m-final` is the final answer.
    expect(rows.map((r) => (r.type === "item" ? r.item.id : r.type))).toEqual(["u1", "work", "p1", "m-final"]);
    if (rows[1]!.type === "work") {
      expect(rows[1]!.items.map((it) => it.id)).toEqual(["c-unphased", "cmd1"]);
    }

    // 2. User-interrupted Codex turn (`cancelled`) preserves partial uncommitted text without dropping it.
    let cancelled = emptyView("codex:s2");
    cancelled = applyUpdate(cancelled, { sessionUpdate: "user_message_chunk", messageId: "u2", content: { type: "text", text: "写一段" } }, 6000, "12");
    cancelled = applyUpdate(cancelled, { sessionUpdate: "ls_turn", state: "started", turnId: "t2" }, 6000, "13");
    cancelled = applyUpdate(cancelled, { sessionUpdate: "agent_message_chunk", messageId: "m-cut", content: { type: "text", text: "写到一半被中断" } }, 6500, "14");
    cancelled = applyUpdate(cancelled, { sessionUpdate: "ls_turn", state: "ended", turnId: "t2", stopReason: "cancelled" }, 7000, "15");

    const cancelledRows = foldTurnTimeline(cancelled.items, new Set(), {
      agent: "codex",
      turnBreaks: cancelled.turnBreaks,
      turnActive: cancelled.turnActive,
    });
    expect(cancelledRows.map((r) => (r.type === "item" ? r.item.id : r.type))).toEqual(["u2", "m-cut", "turn-end-15"]);
  });
});

describe("transcript adapters", () => {
  it("retains original positions across display changes and does not reuse stale folded rows", () => {
    const items: TimelineItem[] = [
      { kind: "thought", text: "summary", id: "note", streaming: false, ts: 1 },
      read("one.ts"), read("two.ts"),
      { kind: "agent", text: "", questions: [{ id: "q", title: "Continue?", options: [] }], streaming: false, id: "ask", ts: 2 },
    ];
    const open = new Set<string>();
    const shown = (agent: string, mode: "normal" | "thinking" | "verbose") =>
      foldTurnTimeline(items, open, { agent, mode }).map(row => row.type === "item" ? row.item.id : row.type);
    expect(shown("claude", "normal")).toEqual(["steps", "ask"]);
    expect(shown("claude", "thinking")).toEqual(["note", "steps", "ask"]);
    expect(shown("claude", "verbose")).toEqual(items.map(item => item.id));
    expect(shown("codex", "verbose")).toEqual(items.slice(1).map(item => item.id));
    expect(transcriptAdapter("unknown", "verbose")).toBe(transcriptAdapter());
  });

  it("keeps Antigravity focus and deliverables out of ordinary step groups", () => {
    const focus = tool({ name: "update_focus", rawInput: { focus: "Review" } });
    const artifact = tool({ name: "write_to_file", toolKind: "edit", rawInput: { IsArtifact: true },
      content: [{ type: "diff", path: "/project/walkthrough.md", oldText: null, newText: "## Done" }] });
    const items = [read("a"), read("b"), focus, artifact];
    for (const agent of ["agy", "antigravity"]) {
      const rows = foldTurnTimeline(items, new Set(), { agent });
      expect(rows.map(row => row.type === "item" ? row.item.id : row.type)).toEqual(["steps", focus.id, artifact.id]);
      expect(transcriptAdapter(agent).tool(artifact, "en")).toMatchObject({ emphasis: "artifact", markdown: "## Done" });
    }
  });

  it("keeps the task list and the implementation plan addressable across interleaved updates", () => {
    let view = emptyView("agy:s");
    const task = { content: "Review", priority: "medium" } as const;
    view = applyUpdate(view, { sessionUpdate: "plan", entries: [{ ...task, status: "pending" }] }, 1, "a");
    view = applyUpdate(view, { sessionUpdate: "plan", planId: "agy-plan:r1", markdown: "# Proposal", entries: [] }, 2, "b");
    view = applyUpdate(view, { sessionUpdate: "plan", entries: [{ ...task, status: "completed" }] }, 3, "c");
    expect(view.items).toMatchObject([{ entries: [{ status: "completed" }] }, { markdown: "# Proposal" }]);
    const reply: TimelineItem = { kind: "agent", id: "reply", text: "Ready", streaming: false, ts: 4 };
    expect(cardsAtTurnEnd([...view.items, reply])).toEqual([view.items[1], reply, view.items[0]]);
    expect(view.items.every(item => transcriptDocument(item, transcriptAdapter("antigravity"), "zh"))).toBe(true);
  });

  it("keeps MCP results visible after progress, even if a same-named tool has an incomplete replay", () => {
    const item = tool({
      detail: { type: "mcp", server: "planner", tool: "update_plan", app: { resourceUri: "ui://planner" } },
      output: "Reading file…\n", content: [{ type: "content", content: { type: "text", text: "Done" } }],
      rawOutput: { truncated: true, content: [] },
    });
    expect(toolOutput(item)).toBe("Reading file…\nDone");
    expect(canReplayWidget(mcpTranscriptWidget(item)!)).toBe(false);
    const failed = tool({ ...read("missing"), status: "failed" });
    const rows = foldTurnTimeline([read("a"), failed, read("b"), item], new Set(), { agent: "gemini" });
    expect(rows.flatMap(row => row.type === "item" ? [row.item] : [])).toEqual(expect.arrayContaining([failed, item]));
  });

  it("keeps same-name artifacts in different folders separate and quotes a section with its nested code", () => {
    const path = "/brain/a/walkthrough.md";
    const other = "/brain/b/walkthrough.md";
    const source = ["# Report", "## Review", "```md", "## Example", "```", "### Result", "OK", "## Next", "Later"].join("\n");
    const artifacts = [write(path), write(other), edit(path)].map(item => ({ ...item, rawInput: { IsArtifact: true } }));
    const docs = [...transcriptDocuments(artifacts, transcriptAdapter("antigravity"), "en").values()];
    expect(docs[0]?.title).toContain("1/2");
    expect(docs[1]?.title).not.toContain("1/2");
    expect(docs[2]?.title).toContain("2/2");
    const partial = tool({ toolKind: "edit", content: [{ type: "diff", path, oldText: null,
      newText: "## Report\n… [已省略 48 KB，完整内容在电脑上]" }] });
    expect(transcriptAdapter("agy").tool({ ...partial, rawInput: { IsArtifact: true } }, "en").markdown).toBeUndefined();
    expect(transcriptDocumentBase("file:///brain/a/walkthrough.md", "/project")).toBe("/brain/a");
    const sections = documentSections(source);
    expect(sections.map(s => s.title)).toEqual(["Review", "Result", "Next"]);
    const quote = sectionQuote(source, path, sections[0]!);
    expect(quote).toContain("walkthrough.md · L2");
    expect(quote).toContain("### Result\nOK");
    expect(quote).not.toContain("## Next");
  });

  it("distinguishes Codex references from code examples and preserves surrounding text", () => {
    const ref = '::codex-inline-vis{file="chart.html"}';
    const example = ["```text", ref, "```"].join("\n");
    expect(transcriptParts(example, false)).toBeUndefined();
    expect(transcriptParts(ref.slice(0, 12), true)).toEqual([{ type: "pending" }]);
    expect(transcriptParts(ref.slice(0, -3), true)).toEqual([{ type: "pending" }]);
    const parts = transcriptParts([example, ref, "Result", '\ue200visualize\ue202{"path":"plot.html"}\ue201'].join("\n"), false);
    expect(parts).toEqual([
      { type: "text", text: example + "\n" }, { type: "visualization", file: "chart.html" },
      { type: "text", text: "Result\n" }, { type: "visualization", file: "plot.html" },
    ]);
  });
});
