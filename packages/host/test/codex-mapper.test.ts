import { describe, expect, it } from "vitest";
import {
  itemToHistory,
  mapApprovalRequest,
  mapQuestionRequest,
  mapNotification,
  spawnedThreads,
  subagentHistory,
  threadToDiscovered,
  threadToHistory,
  toCodexInput,
  turnUnderWay,
  type CodexThreadState,
} from "../src/drivers/codex/mapper.js";

function mapper() {
  const states = new Map<string, CodexThreadState>();
  const stateOf = (id: string) => {
    let state = states.get(id);
    if (!state) states.set(id, (state = {}));
    return state;
  };
  return { states, map: (method: string, params: unknown) => mapNotification(method, params, stateOf) };
}

describe("codex mapper", () => {
  it("exposes fieldless MCP consent as a permission without granting persistent access", () => {
    const request = mapQuestionRequest("mcpServer/elicitation/request", {
      threadId: "t", serverName: "cua_repl", mode: "form",
      message: 'Allow Computer Use to use "Device Hub"?',
      _meta: { callId: "computer-tool", persist: ["session", "always"] },
      requestedSchema: { type: "object", properties: {} },
    }, "mcp-1")!;
    expect(request.update).toMatchObject({
      sessionUpdate: "ls_permission", requestId: "mcp-1", toolCallId: "computer-tool",
      title: 'Allow Computer Use to use "Device Hub"?', detail: "来自 MCP 服务 cua_repl",
    });
    expect(request.update.questions).toBeUndefined();
    expect(request.update.options.map((option) => option.optionId)).toEqual(["accept", "decline", "cancel"]);
    expect(request.respond("accept")).toEqual({ action: "accept", content: {}, _meta: null });
    expect(request.respond("decline")).toEqual({ action: "decline", content: null, _meta: null });
    expect(request.cancel?.()).toEqual({ action: "cancel", content: null, _meta: null });
    expect(request.respond("cancel")).toEqual(request.cancel?.());
  });

  it("does not turn unsupported MCP fields or URL requests into empty consent", () => {
    for (const requestedSchema of [undefined, { type: "object", properties: {}, required: ["missing"] }, {
      type: "object", properties: { nested: { type: "object" } }, required: ["nested"],
    }]) {
      expect(mapQuestionRequest("mcpServer/elicitation/request", { threadId: "t", mode: "form", requestedSchema }, "r")).toBeUndefined();
    }
    expect(mapQuestionRequest("mcpServer/elicitation/request", {
      threadId: "t", mode: "url", requestedSchema: { type: "object", properties: {} },
    }, "r")).toBeUndefined();
    const form = mapQuestionRequest("mcpServer/elicitation/request", {
      threadId: "t", mode: "form", requestedSchema: { type: "object", properties: { name: { type: "string" } } },
    }, "r")!;
    expect(form.update.questions).toHaveLength(1);
    expect(form.cancel?.()).toEqual({ action: "cancel", content: null, _meta: null });
  });

  it("recognizes desktop sub-agents in history and live notifications", () => {
    const { map } = mapper();
    const item = { type: "subAgentActivity", id: "spawn", kind: "started", agentThreadId: "child", agentPath: "/root/reviewer" };
    expect(spawnedThreads(item)).toEqual(["child"]);
    expect(spawnedThreads({ type: "collabAgentToolCall", tool: "spawnAgent", receiverThreadIds: ["native-child"] })).toEqual(["native-child"]);
    expect(itemToHistory(item)?.updates[0]).toMatchObject({ toolCallId: "spawn", detail: { type: "subagent", action: "spawn", task: "reviewer" } });
    expect(map("item/started", { threadId: "parent", item })[0]?.update).toMatchObject({ sessionUpdate: "tool_call", detail: { action: "spawn" } });
    expect(map("item/completed", { threadId: "parent", item })[0]?.update).toMatchObject({ sessionUpdate: "tool_call_update", status: "completed" });
    for (const kind of ["interacted", "completed", "interrupted"]) {
      const next = { ...item, id: kind, kind };
      expect(spawnedThreads(next)).toEqual([]);
      expect(itemToHistory(next)).toBeUndefined();
      expect(map("item/started", { threadId: "parent", item: next })).toEqual([]);
      expect(map("item/completed", { threadId: "parent", item: next })).toEqual([]);
    }
  });

  it("keeps sub-agent turn boundaries separate from the completed spawn call", () => {
    const thread = { id: "child", cwd: "/w", createdAt: 1, updatedAt: 2, turns: [
      { id: "t1", status: "completed" as const, startedAt: 10, completedAt: 11, items: [] },
      { id: "t2", status: "interrupted" as const, startedAt: 12, completedAt: null, items: [] },
    ] };
    expect(subagentHistory(thread)).toEqual([
      { itemId: "turn-start:t1", ts: 10_000, updates: [{ sessionUpdate: "ls_turn", state: "started", turnId: "t1" }] },
      { itemId: "turn-end:t1", ts: 11_000, updates: [{ sessionUpdate: "ls_turn", state: "ended", turnId: "t1", stopReason: "end_turn" }] },
      { itemId: "turn-start:t2", ts: 12_000, updates: [{ sessionUpdate: "ls_turn", state: "started", turnId: "t2" }] },
    ]);
  });

  it("streams an agent message, reconciles mismatched final text, and marks it done", () => {
    const { map } = mapper();
    expect(map("item/agentMessage/delta", { threadId: "t", turnId: "u", itemId: "m", delta: "Hel" })).toEqual([
      { threadId: "t", update: { sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "Hel" } } },
    ]);
    expect(map("item/agentMessage/delta", { threadId: "t", turnId: "u", itemId: "m", delta: "lo" })).toEqual([
      { threadId: "t", update: { sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "lo" } } },
    ]);
    expect(
      map("item/completed", { threadId: "t", turnId: "u", item: { type: "agentMessage", id: "m", text: "Hello" } }),
    ).toEqual([{ threadId: "t", update: { sessionUpdate: "ls_message_done", messageId: "m", role: "agent" }, itemId: "m" }]);

    // If a delta was dropped or rewritten before completion, `item.text` replaces the partial stream.
    map("item/agentMessage/delta", { threadId: "t", turnId: "u", itemId: "m2", delta: "Hel" });
    expect(
      map("item/completed", { threadId: "t", turnId: "u", item: { type: "agentMessage", id: "m2", text: "Hello", phase: "final_answer" } }),
    ).toEqual([
      {
        threadId: "t",
        update: { sessionUpdate: "agent_message_chunk", messageId: "m2", phase: "final_answer", content: { type: "text", text: "Hello" }, replace: true },
      },
      { threadId: "t", update: { sessionUpdate: "ls_message_done", messageId: "m2", role: "agent", phase: "final_answer" }, itemId: "m2" },
    ]);
  });

  it("shows a review as its start, its findings and its end — not the instruction Codex gives itself", () => {
    const { map } = mapper();
    const kinds = (updates: ReturnType<typeof map>) => updates.map((entry) => entry.update.sessionUpdate);
    const prompt = { type: "userMessage", id: "u1", clientId: null, content: [{ type: "text", text: "Review the current code changes." }] };
    const findings = { type: "agentMessage", id: "m1", text: "Nothing to fix." };
    expect(kinds(map("item/started", { threadId: "t", turnId: "u", item: { type: "enteredReviewMode", id: "r1", review: "current changes" } }))).toEqual(["tool_call"]);
    expect(map("item/started", { threadId: "t", turnId: "u", item: prompt })).toEqual([]);
    // The findings come whole, without having been streamed.
    expect(map("item/completed", { threadId: "t", turnId: "u", item: findings }).map((entry) => entry.update)).toEqual([
      { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Nothing to fix." } },
      { sessionUpdate: "ls_message_done", messageId: "m1", role: "agent" },
    ]);
    map("item/completed", { threadId: "t", turnId: "u", item: { type: "exitedReviewMode", id: "r2", review: "Nothing to fix." } });
    // After the review, a message without a client id (typed in the TUI) is the user's again.
    expect(kinds(map("item/started", { threadId: "t", turnId: "u2", item: { ...prompt, id: "u2" } }))).toEqual(["user_message_chunk"]);

    const history = threadToHistory({
      id: "t",
      cwd: "/w",
      createdAt: 1,
      updatedAt: 2,
      turns: [
        {
          id: "turn-1",
          status: "completed",
          items: [{ type: "enteredReviewMode", id: "r1", review: "current changes" }, prompt, { type: "exitedReviewMode", id: "r2", review: "Nothing to fix." }, findings],
        },
        { id: "turn-2", status: "completed", items: [{ ...prompt, id: "u2" }] },
      ],
    });
    expect(history.map((item) => item.itemId)).toEqual(["r1", "r2", "m1", "u2"]);
  });

  it("tracks the active turn and maps stop reasons", () => {
    const { map, states } = mapper();
    map("turn/started", { threadId: "t", turn: { id: "turn-1", items: [], status: "inProgress" } });
    expect(states.get("t")?.activeTurnId).toBe("turn-1");
    const done = map("turn/completed", {
      threadId: "t",
      turn: { id: "turn-1", items: [], status: "failed", error: { message: "quota exceeded", additionalDetails: "try later" } },
    });
    expect(states.get("t")?.activeTurnId).toBeUndefined();
    expect(done.map((m) => m.update)).toEqual([
      { sessionUpdate: "ls_turn", state: "ended", turnId: "turn-1", stopReason: "error" },
      { sessionUpdate: "ls_error", code: "turn_failed", message: "quota exceeded", hint: "try later" },
    ]);
  });

  it("maps a command's lifecycle to a tool call", () => {
    const { map } = mapper();
    const item = { type: "commandExecution", id: "c1", command: "ls -la", cwd: "/w", status: "inProgress" };
    expect(map("item/started", { threadId: "t", turnId: "u", item })[0]?.update).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "c1",
      title: "ls -la",
      kind: "execute",
      status: "in_progress",
    });
    expect(map("item/commandExecution/outputDelta", { threadId: "t", turnId: "u", itemId: "c1", delta: "a\n" })[0]?.update).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      appendOutput: "a\n",
    });
    const finished = map("item/completed", {
      threadId: "t",
      turnId: "u",
      item: { ...item, status: "failed", exitCode: 2, durationMs: 10, aggregatedOutput: "a\n" },
    })[0];
    expect(finished?.itemId).toBe("c1");
    expect(finished?.update).toMatchObject({ status: "failed", rawOutput: { exitCode: 2 } });
    expect(finished?.update).not.toHaveProperty("appendOutput");
  });

  it("emits the user message once, from item/started", () => {
    const { map } = mapper();
    const item = { type: "userMessage", id: "u1", content: [{ type: "text", text: "hi", text_elements: [] }] };
    const started = map("item/started", { threadId: "t", turnId: "x", item });
    expect(started).toEqual([
      { threadId: "t", update: { sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: "hi" } }, itemId: "u1" },
    ]);
    expect(map("item/completed", { threadId: "t", turnId: "x", item })).toEqual([]);
  });

  it("maps thread status, names and resolved requests", () => {
    const { map } = mapper();
    expect(map("thread/status/changed", { threadId: "t", status: { type: "active", activeFlags: ["waitingOnApproval"] } })[0]?.update).toEqual({
      sessionUpdate: "ls_status",
      state: "waiting",
    });
    expect(map("thread/name/updated", { threadId: "t", threadName: "Fix login" })[0]?.update).toEqual({
      sessionUpdate: "session_info_update",
      title: "Fix login",
    });
    expect(map("serverRequest/resolved", { threadId: "t", requestId: 7 })[0]?.update).toEqual({
      sessionUpdate: "ls_permission_resolved",
      requestId: "7",
    });
    // A retry keeps the turn going: a warning clients fold into one counting line.
    expect(map("error", { threadId: "t", turnId: "u", willRetry: true, error: { message: "Reconnecting... 2/5", codexErrorInfo: "serverOverloaded", additionalDetails: "at capacity" } }).map((entry) => entry.update)).toEqual([
      { sessionUpdate: "ls_notice", level: "warning", title: "Reconnecting... 2/5", detail: "overloaded: at capacity" },
    ]);
    expect(map("error", { threadId: "t", turnId: "u", willRetry: false, error: { message: "exceeded retry limit", codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } } }).map((entry) => entry.update)).toEqual([
      { sessionUpdate: "ls_error", code: "rate_limit", message: "exceeded retry limit", hint: undefined },
    ]);
  });

  it("converts thread history and discovery metadata", () => {
    const thread = {
      id: "t",
      cwd: "/w",
      name: "Fix login",
      preview: "the login is broken",
      createdAt: 10,
      updatedAt: 20,
      status: { type: "notLoaded" },
      turns: [
        {
          id: "turn-1",
          status: "completed" as const,
          items: [
            { type: "userMessage", id: "u1", content: [{ type: "text", text: "fix it" }] },
            { type: "reasoning", id: "r1", summary: ["thinking"], content: [] },
            { type: "fileChange", id: "f1", status: "completed", changes: [{ path: "/w/a.ts", kind: { type: "update", move_path: null }, diff: "@@" }] },
            { type: "agentMessage", id: "m1", text: "done" },
            { type: "hookPrompt", id: "h1", fragments: [] },
          ],
        },
      ],
    };
    expect(threadToDiscovered(thread)).toMatchObject({ nativeId: "t", title: "Fix login", createdAt: 10_000, updatedAt: 20_000, state: "idle" });
    const history = threadToHistory(thread);
    expect(history.map((h) => h.itemId)).toEqual(["u1", "r1", "f1", "m1"]);
    expect(history[2]?.updates[0]).toMatchObject({
      sessionUpdate: "tool_call",
      title: "Edit a.ts",
      kind: "edit",
      content: [{ type: "patch", path: "/w/a.ts", change: "update", diff: "@@" }],
    });
    expect(itemToHistory({ type: "agentMessage", id: "empty", text: "" })).toBeUndefined();
  });

  it("maps approval requests to options and back to decisions", () => {
    const request = mapApprovalRequest(
      "item/commandExecution/requestApproval",
      { threadId: "t", turnId: "u", itemId: "c1", command: "rm -rf build" },
      "42",
    );
    expect(request?.update).toMatchObject({ sessionUpdate: "ls_permission", requestId: "42", toolCallId: "c1", detail: "rm -rf build" });
    expect(request?.update.options.map((o) => o.optionId)).toEqual(["accept", "acceptForSession", "decline", "cancel"]);
    expect(request?.respond("acceptForSession")).toEqual({ decision: "acceptForSession" });
    const permissions = mapApprovalRequest(
      "item/permissions/requestApproval",
      { threadId: "t", permissions: { network: { enabled: true }, fileSystem: null } },
      "43",
    );
    expect(permissions?.update).toMatchObject({
      sessionUpdate: "ls_permission",
      requestId: "43",
      title: "Grant additional permissions",
      detail: "网络访问：允许网络访问",
      tool: {
        title: "Permissions",
        kind: "other",
        rawInput: { permissions: { network: { enabled: true }, fileSystem: null } },
        locations: [],
      },
    });
    expect(permissions?.respond("session")).toEqual({ permissions: { network: { enabled: true }, fileSystem: null }, scope: "session" });
    expect(permissions?.respond("deny")).toEqual({ permissions: {}, scope: "turn" });

    // X2: Always format full structured permission scope alongside reason (never hide paths/hosts/entitlements/unknown keys).
    const richPerms = {
      fileSystem: { read: ["/repo/secrets", "/etc/hosts"], write: ["/repo/out"] },
      network: { enabled: true, hosts: ["api.example.com", "cdn.example.com"], rules: [{ protocol: "https", port: 443 }] },
      macos: { accessibility: true, preferences: "read_write", automations: { bundle_ids: ["com.apple.Safari"] } },
      clipboard: { mode: "read" },
    };
    const scoped = mapApprovalRequest(
      "item/permissions/requestApproval",
      {
        threadId: "t",
        itemId: "perm-item-1",
        reason: "Need to inspect logs and upload report",
        permissions: richPerms,
      },
      "44",
    );
    expect(scoped?.update.detail).toContain("Need to inspect logs and upload report");
    expect(scoped?.update.detail).toContain("/repo/secrets");
    expect(scoped?.update.detail).toContain("/etc/hosts");
    expect(scoped?.update.detail).toContain("/repo/out");
    expect(scoped?.update.detail).toContain("api.example.com");
    expect(scoped?.update.detail).toContain("cdn.example.com");
    expect(scoped?.update.detail).toContain("accessibility");
    expect(scoped?.update.detail).toContain("preferences=read_write");
    expect(scoped?.update.detail).toContain("com.apple.Safari");
    expect(scoped?.update.detail).toContain("clipboard");
    expect(scoped?.update.tool).toEqual({
      title: "Permissions",
      kind: "other",
      rawInput: { reason: "Need to inspect logs and upload report", permissions: richPerms },
      locations: [{ path: "/repo/secrets" }, { path: "/etc/hosts" }, { path: "/repo/out" }],
    });
    expect(mapApprovalRequest("item/tool/requestUserInput", { threadId: "t" }, "44")).toBeUndefined();
  });

  it("converts client content to Codex input", () => {
    expect(
      toCodexInput([
        { type: "text", text: "look" },
        { type: "image", mimeType: "image/png", data: "AAAA" },
        { type: "resource_link", uri: "file:///w/shot.png", name: "shot.png" },
        { type: "resource_link", uri: "file:///D:/DEV/xian/_artifacts/slash.gif", name: "slash.gif" },
        { type: "resource_link", uri: "file:///w/src/a.ts", name: "a.ts" },
        {
          type: "resource",
          resource: { uri: "attachment:notes.md", mimeType: "text/markdown", text: "# Hello" },
        },
        {
          type: "resource",
          resource: { uri: "attachment:clip.png", mimeType: "image/png", blob: "BBBB" },
        },
      ]),
    ).toEqual([
      { type: "text", text: "look", text_elements: [] },
      { type: "image", url: "data:image/png;base64,AAAA" },
      { type: "localImage", path: "/w/shot.png" },
      { type: "localImage", path: "D:/DEV/xian/_artifacts/slash.gif" },
      { type: "text", text: "@/w/src/a.ts", text_elements: [] },
      { type: "text", text: '<context ref="notes.md">\n# Hello\n</context>', text_elements: [] },
      { type: "image", url: "data:image/png;base64,BBBB" },
    ]);
  });
});

describe("command titles", () => {
  it("unwraps the login-shell wrapper", async () => {
    const { unwrapShell } = await import("../src/drivers/codex/mapper.js");
    expect(unwrapShell("/bin/zsh -lc 'touch approved.txt'")).toBe("touch approved.txt");
    expect(unwrapShell("bash -c \"ls -la\"")).toBe("ls -la");
    expect(unwrapShell("/bin/zsh -lc 'echo '\\''hi'\\'''")).toBe("echo 'hi'");
    expect(unwrapShell("git status")).toBe("git status");
  });

  it("uses Codex's parsed command actions for the title", () => {
    const states = new Map();
    const map = (item: Record<string, unknown>) =>
      mapNotification("item/started", { threadId: "t", turnId: "u", item }, (id) => states.get(id) ?? states.set(id, {}).get(id))[0]?.update;
    expect(map({ type: "commandExecution", id: "a", command: "/bin/zsh -lc 'cat src/a.ts'", commandActions: [{ type: "read", command: "cat src/a.ts", name: "a.ts", path: "src/a.ts" }] })).toMatchObject({
      title: "Read a.ts",
      kind: "read",
    });
    expect(map({ type: "commandExecution", id: "b", command: "/bin/zsh -lc 'rg TODO src'", commandActions: [{ type: "search", command: "rg TODO src", query: "TODO", path: "src" }] })).toMatchObject({
      title: "Search “TODO” in src",
      kind: "search",
    });
    expect(map({ type: "commandExecution", id: "c", command: "/bin/zsh -lc 'npm test'", commandActions: [{ type: "unknown", command: "npm test" }] })).toMatchObject({
      title: "npm test",
      kind: "execute",
      rawInput: { command: "npm test" },
    });
  });
});

describe("a thread joined while its turn is running", () => {
  it("reports a message that was already being written whole when it completes, not the part that arrives", () => {
    const { map, states } = mapper();
    states.set("t", { activeTurnId: "turn-1", midTurn: true });
    // Its start was before the join: the rest of it isn't shown as it comes.
    expect(map("item/agentMessage/delta", { threadId: "t", turnId: "turn-1", itemId: "m1", delta: "lf of it" })).toEqual([]);
    expect(map("item/completed", { threadId: "t", turnId: "turn-1", item: { type: "agentMessage", id: "m1", text: "All of it" } }).map((entry) => entry.update)).toEqual([
      { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "All of it" } },
      { sessionUpdate: "ls_message_done", messageId: "m1", role: "agent" },
    ]);
    // One that starts after the join streams as usual, and so does the next turn.
    map("item/started", { threadId: "t", turnId: "turn-1", item: { type: "agentMessage", id: "m2", text: "" } });
    expect(map("item/agentMessage/delta", { threadId: "t", turnId: "turn-1", itemId: "m2", delta: "Next" })).toHaveLength(1);
    expect(map("item/completed", { threadId: "t", turnId: "turn-1", item: { type: "agentMessage", id: "m2", text: "Next" } }).map((entry) => entry.update.sessionUpdate)).toEqual(["ls_message_done"]);
    map("turn/completed", { threadId: "t", turn: { id: "turn-1", items: [], status: "completed" } });
    expect(map("item/agentMessage/delta", { threadId: "t", turnId: "turn-2", itemId: "m3", delta: "Hi" })).toHaveLength(1);
  });

  it("reports a tool whose start it didn't see as the whole tool, with its output", () => {
    const { map } = mapper();
    const command = { type: "commandExecution", id: "c1", command: "make", cwd: "/w", status: "completed", exitCode: 0, aggregatedOutput: "ok\n" };
    expect(map("item/commandExecution/outputDelta", { threadId: "t", turnId: "u", itemId: "c1", delta: "ok\n" })).toEqual([]);
    const whole = map("item/completed", { threadId: "t", turnId: "u", item: command });
    expect(whole.map((entry) => [entry.update.sessionUpdate, entry.itemId])).toEqual([
      ["tool_call", undefined],
      ["tool_call_update", "c1"],
    ]);
    expect(whole[1]?.update).toMatchObject({ status: "completed", appendOutput: "ok\n" });
  });

  it("leaves a command still running, and a turn that only looks interrupted from another process, out of history", () => {
    const thread = {
      id: "t",
      cwd: "/w",
      createdAt: 1,
      updatedAt: 2,
      turns: [
        {
          id: "turn-1",
          // How a process that doesn't run the thread reads a turn that is running: stopped, with no end.
          status: "interrupted" as const,
          startedAt: 10,
          completedAt: null,
          items: [
            { type: "agentMessage", id: "m1", text: "Looking." },
            { type: "commandExecution", id: "c1", command: "make", cwd: "/w", status: "inProgress" },
          ],
        },
      ],
    };
    expect(turnUnderWay(thread.turns[0])).toBe(true);
    expect(threadToHistory(thread).map((item) => item.itemId)).toEqual(["m1"]);
    // A turn that really was interrupted has the time it ended.
    expect(turnUnderWay({ ...thread.turns[0]!, completedAt: 12 })).toBe(false);
  });

  it("gives a failed turn's error the id its history has, so it isn't logged twice", () => {
    const { map } = mapper();
    const failed = { id: "turn-1", items: [], status: "failed" as const, error: { message: "quota exceeded" } };
    expect(map("turn/completed", { threadId: "t", turn: failed }).at(-1)?.itemId).toBe("turn-error:turn-1");
    expect(threadToHistory({ id: "t", cwd: "/w", createdAt: 1, updatedAt: 2, turns: [failed] }).map((item) => item.itemId)).toEqual(["turn-error:turn-1"]);
  });

  it("stamps finished turn completedAt on the final agent reply so clients can compute turn duration", () => {
    const history = threadToHistory({
      id: "t",
      cwd: "/w",
      createdAt: 1000,
      updatedAt: 1832,
      turns: [
        {
          id: "turn-1",
          status: "completed",
          startedAt: 1000,
          completedAt: 1832,
          items: [
            { type: "userMessage", id: "u1", content: [{ type: "text", text: "analyze" }] },
            { type: "agentMessage", id: "c1", text: "Looking..." },
            { type: "commandExecution", id: "cmd1", command: "ls", cwd: "/w", status: "completed" },
            { type: "agentMessage", id: "final", text: "Here is the answer." },
          ],
        },
      ],
    });
    expect(history.map((item) => [item.itemId, item.ts])).toEqual([
      ["u1", 1_000_000],
      ["c1", 1_000_000],
      ["cmd1", 1_000_000],
      ["final", 1_832_000],
    ]);
  });
});

describe("client message ids", () => {
  it("uses the client's id for messages sent through LinkShell", () => {
    const history = itemToHistory({ type: "userMessage", id: "u9", clientId: "c-42", content: [{ type: "text", text: "hi" }] });
    expect(history?.itemId).toBe("u9");
    expect(history?.updates[0]).toMatchObject({ messageId: "local-c-42" });
    expect(
      itemToHistory({ type: "userMessage", id: "u10", clientUserMessageId: "c-43", content: [{ type: "text", text: "hi2" }] })?.updates[0],
    ).toMatchObject({ messageId: "local-c-43" });
    expect(itemToHistory({ type: "userMessage", id: "u8", clientId: null, content: [{ type: "text", text: "tui" }] })?.updates[0]).toMatchObject({
      messageId: "u8",
    });
  });
});

describe("Codex Desktop's async questions", () => {
  // As thread/read returns them (Codex Desktop 26.x, `request_user_input_async`).
  const asked = {
    type: "agentMessage",
    id: "call_06bc",
    text: "文字是否还会明显先于背景变化？\n- 已经同步\n- 仍然文字先变",
    phase: "final_answer",
    delivery: "async",
    questions: [{ title: "文字是否还会明显先于背景变化？", options: ["已经同步", "仍然文字先变"] }],
  };
  const expected = [{ id: JSON.stringify(["request_user_input_async", "call_06bc", 0]), title: "文字是否还会明显先于背景变化？", options: ["已经同步", "仍然文字先变"] }];

  it("keeps an anchor for question-only items in both history and live completion", () => {
    const item = { ...asked, text: "" };
    const { map } = mapper();
    const updates = map("item/completed", { threadId: "t", turnId: "u", item }).map(entry => entry.update);
    expect(updates).toEqual(itemToHistory(item)?.updates);
    expect(updates).toMatchObject([
      { sessionUpdate: "agent_message_chunk", messageId: item.id },
      { sessionUpdate: "ls_message_done", messageId: item.id, questions: expected },
    ]);
  });

  it("come with the message in history, quoted by the id Desktop's answer uses", () => {
    expect(itemToHistory(asked)?.updates.at(-1)).toEqual({
      sessionUpdate: "ls_message_done",
      messageId: "call_06bc",
      role: "agent",
      phase: "final_answer",
      questions: expected,
    });
  });

  it("come with the message live, whether its start was seen or not", () => {
    const { map } = mapper();
    const updates = map("item/completed", { threadId: "t", turnId: "u", item: asked }).map((entry) => entry.update);
    expect(updates.at(-1)).toMatchObject({ sessionUpdate: "ls_message_done", questions: expected });
  });

  it("are left out of an ordinary message, and an entry without a title keeps the others' places", () => {
    expect(itemToHistory({ type: "agentMessage", id: "m", text: "hi" })?.updates.at(-1)).not.toHaveProperty("questions");
    expect(itemToHistory({ ...asked, delivery: "inline" })?.updates.at(-1)).not.toHaveProperty("questions");
    const second = itemToHistory({ ...asked, questions: [{ options: ["x"] }, { title: "Second?", options: ["a", 3, ""] }] })?.updates.at(-1);
    expect(second).toMatchObject({ questions: [{ id: JSON.stringify(["request_user_input_async", "call_06bc", 1]), title: "Second?", options: ["a"] }] });
  });
});

describe("token usage and mid-turn command streaming", () => {
  it("maps tokens and accounting in thread/tokenUsage/updated for session totals and turn fallbacks", () => {
    const { map, states } = mapper();
    states.set("t-1", { activeTurnId: "turn-9" });

    const sessionUpdate = map("thread/tokenUsage/updated", {
      threadId: "t-1",
      tokenUsage: {
        modelContextWindow: 200_000,
        last: { totalTokens: 1_200, inputTokens: 800, outputTokens: 300, reasoningOutputTokens: 100, cachedInputTokens: 250 },
        total: { totalTokens: 5_400, inputTokens: 4_000, outputTokens: 1_000, reasoningOutputTokens: 400, cachedInputTokens: 1_500 },
      },
    });
    expect(sessionUpdate).toEqual([{
      threadId: "t-1",
      itemId: undefined,
      update: {
        sessionUpdate: "usage_update",
        usedTokens: 1_200,
        contextWindow: 200_000,
        tokens: {
          totalTokens: 5_400,
          inputTokens: 4_000,
          outputTokens: 1_000,
          thoughtTokens: 400,
          cachedReadTokens: 1_500,
        },
        accounting: {
          id: "t-1:turn-9:5400",
          scope: "session",
        },
      },
    }]);

    const turnFallback = map("thread/tokenUsage/updated", {
      threadId: "t-1",
      tokenUsage: {
        last: { totalTokens: 700, inputTokens: 500, outputTokens: 200 },
      },
    });
    expect(turnFallback[0]?.update).toMatchObject({
      sessionUpdate: "usage_update",
      usedTokens: 700,
      tokens: { totalTokens: 700, inputTokens: 500, outputTokens: 200 },
      accounting: { id: "turn-9", scope: "turn" },
    });
  });

  it("streams live outputDelta and patchUpdated for underWay items joined mid-turn while preserving pre-join output", () => {
    const { map, states } = mapper();
    states.set("t-mid", {
      begun: new Set(["cmd-1", "patch-1"]),
      joinedUnderWay: new Map([["cmd-1", ""], ["patch-1", ""]]),
    });

    expect(map("item/commandExecution/outputDelta", { threadId: "t-mid", itemId: "cmd-1", delta: "live line\n" })).toEqual([
      { threadId: "t-mid", itemId: undefined, update: { sessionUpdate: "tool_call_update", toolCallId: "cmd-1", appendOutput: "live line\n" } },
    ]);
    expect(map("item/fileChange/patchUpdated", {
      threadId: "t-mid",
      itemId: "patch-1",
      changes: [{ path: "src/a.ts", oldText: "a", newText: "b" }],
    })[0]?.update).toMatchObject({
      sessionUpdate: "tool_call_update",
      toolCallId: "patch-1",
      content: [{ type: "patch", path: "src/a.ts" }],
    });

    // When completion reveals pre-join output ahead of what streamed after join, full aggregatedOutput replaces the partial tail.
    const done = map("item/completed", {
      threadId: "t-mid",
      item: {
        type: "commandExecution",
        id: "cmd-1",
        command: "make test",
        cwd: "/w",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "pre-join\nlive line\n",
      },
    });
    expect(done[0]?.update).toMatchObject({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-1",
      status: "completed",
      replaceOutput: "pre-join\nlive line\n",
    });
  });

  it("prefers Codex recencyAt over metadata updatedAt in threadToDiscovered", () => {
    expect(
      threadToDiscovered({
        id: "t-recency",
        cwd: "/w",
        createdAt: 1000,
        updatedAt: 5000,
        recencyAt: 2000,
      }).updatedAt,
    ).toBe(2_000_000);
    expect(
      threadToDiscovered({
        id: "t-legacy",
        cwd: "/w",
        createdAt: 1000,
        updatedAt: 5000,
        recencyAt: null,
      }).updatedAt,
    ).toBe(5_000_000);
    expect(
      threadToDiscovered({
        id: "t-zero",
        cwd: "/w",
        createdAt: 1000,
        updatedAt: 5000,
        recencyAt: 0,
      }).updatedAt,
    ).toBe(5_000_000);
  });

  it("reconciles a missed completion from full snapshots while preserving interleaved partial answers and plans", () => {
    const { map } = mapper();
    const send = (method: string, params: object) => map(method, { threadId: "t", ...params }).map(e => e.update);
    send("turn/started", { turn: { id: "turn", status: "inProgress" } });
    const partial = { type: "agentMessage", phase: "partial_answer", id: "answer", text: "First" };
    send("item/started", { item: partial });
    send("item/agentMessage/delta", { itemId: "answer", delta: "Fir" });
    expect(send("item/plan/delta", { itemId: "plan", delta: "Review" })).toHaveLength(1);
    const final = { type: "agentMessage", phase: "final_answer", id: "final", text: "Done" };
    expect(send("item/started", { item: final })).toEqual([]);
    send("item/completed", { item: final });
    const end = send("turn/completed", { turn: {
      id: "turn", status: "completed", itemsView: "full", items: [partial, { type: "plan", id: "plan", text: "Review" }, final],
    } });
    expect(end).toMatchObject([
      { sessionUpdate: "agent_message_chunk", messageId: "answer", content: { text: "First" }, replace: true },
      { sessionUpdate: "ls_message_done", messageId: "answer" },
      { sessionUpdate: "ls_message_done", messageId: "plan" },
      { sessionUpdate: "ls_turn", state: "ended" },
    ]);
  });

  it("keeps raw reasoning out of both live and replayed messages and corrects a summary at completion", () => {
    const { map } = mapper();
    const item = { type: "reasoning", id: "r", content: ["internal"] };
    expect(itemToHistory(item)).toBeUndefined();
    expect(map("item/reasoning/textDelta", { threadId: "t", itemId: "r", delta: "internal" })).toEqual([]);
    map("item/reasoning/summaryTextDelta", { threadId: "t", itemId: "r", delta: "Sum" });
    expect(map("item/completed", { threadId: "t", item: { ...item, summary: ["Summary"] } })[0]?.update)
      .toMatchObject({ sessionUpdate: "agent_thought_chunk", replace: true, content: { text: "Summary" } });
  });

  it("keeps user-facing MCP blocks in their original order without agent-only text", () => {
    const content = [
      { type: "text", text: "Intro" }, { type: "audio", mimeType: "audio/wav", data: "UklGRg==" },
      { type: "resource", resource: { uri: "attachment:notes", text: "Notes" } },
      { type: "text", text: "Private", annotations: { audience: ["assistant"] } },
      { type: "text", text: "End" },
    ];
    const call = itemToHistory({ type: "mcpToolCall", id: "m", server: "demo", tool: "read", status: "completed", result: { content } });
    expect(call?.updates.at(-1)).toMatchObject({ content: [0, 1, 2, 4].map(index => ({ type: "content", content: content[index] })) });
  });

  it("retracts uncommitted streamed messages on retry, model reroute, superseding message, or completed turn while preserving interrupted turns", () => {
    const { map } = mapper();

    // 1. Stream retry (`willRetry: true`) retracts uncommitted thought and agent message drafts.
    map("turn/started", { threadId: "t", turn: { id: "turn-1", items: [], status: "inProgress" } });
    map("item/reasoning/summaryTextDelta", { threadId: "t", turnId: "turn-1", itemId: "r-aborted", delta: "thinking..." });
    map("item/started", { threadId: "t", turnId: "turn-1", item: { type: "agentMessage", id: "m-aborted", phase: "final_answer", text: "" } });
    map("item/agentMessage/delta", { threadId: "t", turnId: "turn-1", itemId: "m-aborted", delta: "所以我对这轮实验的结论是：**针对" });

    const onRetry = map("error", {
      threadId: "t",
      turnId: "turn-1",
      willRetry: true,
      error: { message: "Reconnecting... 1/5", codexErrorInfo: "serverOverloaded" },
    }).map((e) => e.update);
    expect(onRetry).toEqual([
      { sessionUpdate: "agent_thought_chunk", messageId: "r-aborted", content: { type: "text", text: "" }, replace: true },
      { sessionUpdate: "ls_message_done", messageId: "r-aborted", role: "thought" },
      { sessionUpdate: "agent_message_chunk", messageId: "m-aborted", phase: "final_answer", content: { type: "text", text: "" }, replace: true },
      { sessionUpdate: "ls_message_done", messageId: "m-aborted", role: "agent", phase: "final_answer" },
      { sessionUpdate: "ls_notice", level: "warning", title: "Reconnecting... 1/5", detail: "overloaded" },
    ]);

    // 2. A second `agentMessage` starting while an earlier `agentMessage` never completed retracts the aborted draft.
    map("item/agentMessage/delta", { threadId: "t", turnId: "turn-1", itemId: "m-draft", delta: "Half sentence..." });
    const onNextStart = map("item/started", {
      threadId: "t",
      turnId: "turn-1",
      item: { type: "agentMessage", id: "m-final", phase: "final_answer", text: "" },
    }).map((e) => e.update);
    expect(onNextStart).toEqual([
      { sessionUpdate: "agent_message_chunk", messageId: "m-draft", content: { type: "text", text: "" }, replace: true },
      { sessionUpdate: "ls_message_done", messageId: "m-draft", role: "agent" },
    ]);
    map("item/agentMessage/delta", { threadId: "t", turnId: "turn-1", itemId: "m-final", delta: "对，推荐的单人 windows_activity" });
    map("item/completed", {
      threadId: "t",
      turnId: "turn-1",
      item: { type: "agentMessage", id: "m-final", phase: "final_answer", text: "对，推荐的单人 windows_activity" },
    });

    // 3. Trailing uncommitted draft at normal `turn/completed` (when a completed message already exists) is retracted.
    map("item/agentMessage/delta", { threadId: "t", turnId: "turn-1", itemId: "m-stray", delta: "dangling" });
    const onTurnDone = map("turn/completed", {
      threadId: "t",
      turn: { id: "turn-1", items: [], status: "completed" },
    }).map((e) => e.update);
    expect(onTurnDone).toEqual([
      { sessionUpdate: "agent_message_chunk", messageId: "m-stray", content: { type: "text", text: "" }, replace: true },
      { sessionUpdate: "ls_message_done", messageId: "m-stray", role: "agent" },
      { sessionUpdate: "ls_turn", state: "ended", turnId: "turn-1", stopReason: "end_turn" },
    ]);

    // 4. User-interrupted turn (`status: "interrupted"`) does NOT retract partial streamed output.
    map("turn/started", { threadId: "t", turn: { id: "turn-2", items: [], status: "inProgress" } });
    map("item/agentMessage/delta", { threadId: "t", turnId: "turn-2", itemId: "m-partial", delta: "User hit stop here" });
    const onInterrupted = map("turn/completed", {
      threadId: "t",
      turn: { id: "turn-2", items: [], status: "interrupted" },
    }).map((e) => e.update);
    expect(onInterrupted).toEqual([
      { sessionUpdate: "ls_turn", state: "ended", turnId: "turn-2", stopReason: "cancelled" },
    ]);
  });
});
