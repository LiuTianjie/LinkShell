import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SessionUpdate } from "@linkshell/wire";
import { CodexDriver } from "../src/drivers/codex/driver.js";
import type { DriverHost } from "../src/drivers/types.js";

// A Codex sub-agent's approval is asked in its parent session. Answered in another client (the
// TUI, the Desktop app), Codex says so on the sub-agent's thread: the parent's card must close.

describe("A Codex sub-agent's approval answered elsewhere", () => {
  it("is resolved in the parent session the request was shown in", () => {
    const updates: { nativeId: string; update: SessionUpdate }[] = [];
    const host = {
      update: (_agent: string, nativeId: string, update: SessionUpdate) => updates.push({ nativeId, update }),
      log: () => {},
      tasks: () => [],
    } as unknown as DriverHost;
    const driver = new CodexDriver({ socketPath: join(tmpdir(), "unused-codex.sock"), sharedSocketPath: false, desktopBusPath: false, clientVersion: "test" });
    const internal = driver as unknown as {
      host: DriverHost;
      attached: Set<string>;
      children: Map<string, { threadId: string; toolCallId: string }>;
      approvals: Map<string, { threadId: string; abandon: () => void }>;
      onNotification: (method: string, params: unknown, from: "own" | "shared") => void;
    };
    internal.host = host;
    internal.attached.add("parent");
    internal.children.set("child", { threadId: "parent", toolCallId: "spawn-call" });
    let abandoned = false;
    internal.approvals.set("7", { threadId: "parent", abandon: () => { abandoned = true; } });

    internal.onNotification("serverRequest/resolved", { threadId: "child", requestId: 7 }, "own");

    expect(abandoned).toBe(true);
    expect(updates).toEqual([{ nativeId: "parent", update: { sessionUpdate: "ls_permission_resolved", requestId: "7" } }]);
  });
});

describe("Codex tools when their turn stops", () => {
  const run = async (status: string, late?: Record<string, unknown>) => {
    const { mapNotification } = await import("../src/drivers/codex/mapper.js");
    const states = new Map<string, object>();
    const stateOf = (id: string) => (states.get(id) ?? states.set(id, {}).get(id)) as never;
    const map = (method: string, params: unknown) => mapNotification(method, params, stateOf).map((entry) => entry.update);
    map("turn/started", { threadId: "t", turn: { id: "u", items: [], status: "inProgress" } });
    map("item/started", { threadId: "t", turnId: "u", item: { type: "mcpToolCall", id: "mcp-1", server: "figma", tool: "get_file", status: "inProgress", arguments: {} } });
    map("item/started", { threadId: "t", turnId: "u", item: { type: "commandExecution", id: "cmd-1", command: "npm run dev", status: "inProgress" } });
    const ended = map("turn/completed", { threadId: "t", turn: { id: "u", items: [], status } });
    const after = late ? map("item/completed", { threadId: "t", turnId: "u", item: late }) : [];
    return { ended, after };
  };
  const closed = (updates: SessionUpdate[]) => updates.filter((update) => update.sessionUpdate === "tool_call_update").map((update) => [update.toolCallId, update.status]);

  it("ends a tool an interrupted turn left open as failed, but not a command that may run on in the background", async () => {
    expect(closed((await run("interrupted")).ended)).toEqual([["mcp-1", "failed"]]);
    expect(closed((await run("failed")).ended)).toEqual([["mcp-1", "failed"]]);
  });

  it("closes nothing at the end of a turn that completed", async () => {
    expect(closed((await run("completed")).ended)).toEqual([]);
  });

  it("still shows a late end with its own status", async () => {
    const { after } = await run("interrupted", { type: "mcpToolCall", id: "mcp-1", server: "figma", tool: "get_file", status: "completed", arguments: {}, result: { content: [] } });
    expect(after.find((update) => update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")).toMatchObject({ toolCallId: "mcp-1", status: "completed" });
  });
});
