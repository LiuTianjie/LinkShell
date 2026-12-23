import { describe, expect, it } from "vitest";
import { ABANDON, type RpcId, type SessionUpdate } from "@linkshell/wire";
import { CodexDriver } from "../src/drivers/codex/driver.js";
import type { DriverHost } from "../src/drivers/types.js";

/** An MCP form the host has no way to show: a mode it doesn't know. */
const form = { threadId: "t1", serverName: "vault", mode: "openai/userVerification", message: "Confirm it is you", _meta: { callId: "verify-tool" } };

function harness() {
  const updates: SessionUpdate[] = [];
  const logs: string[] = [];
  const driver = new CodexDriver({ socketPath: "/tmp/unused.sock", hostVersion: "test", sharedSocketPath: false });
  const internal = driver as unknown as {
    host: DriverHost;
    attached: Set<string>;
    inShared: Set<string>;
    kept: Set<string>;
    onServerRequest(method: string, params: unknown, id: RpcId, from: "own" | "shared"): unknown;
    onNotification(method: string, params: unknown, from: "own" | "shared"): void;
  };
  internal.host = {
    update: (_agent: string, _nativeId: string, update: SessionUpdate) => { updates.push(update); },
    tasks: () => [],
    state: () => ({ get: () => undefined, set: () => {} }),
    log: (message: string) => { logs.push(message); },
  } as unknown as DriverHost;
  internal.attached.add("t1");
  const ask = (from: "own" | "shared", id: RpcId = 7) => internal.onServerRequest("mcpServer/elicitation/request", form, id, from);
  return { internal, updates, logs, ask };
}
/** What a request was answered with, or "open" while nothing has been sent back. */
async function answerOf(result: unknown): Promise<unknown> {
  return Promise.race([Promise.resolve(result), new Promise((resolve) => setTimeout(() => resolve("open"), 50))]);
}

describe("an MCP form the host can't show", () => {
  it("is declined with a notice on a thread only this host has", async () => {
    const { updates, ask } = harness();
    expect(await answerOf(ask("own"))).toEqual({ action: "decline", content: null, _meta: null });
    expect(updates).toEqual([expect.objectContaining({ sessionUpdate: "ls_notice", level: "warning", title: "无法显示这个 MCP 表单请求，已自动拒绝" })]);
  });

  it("is left open, with a card, on a thread the TUI opened on this host's app-server", async () => {
    const { internal, updates, logs, ask } = harness();
    internal.kept.add("t1");
    const result = ask("own");
    expect(await answerOf(result)).toBe("open");
    expect(updates).toEqual([expect.objectContaining({ sessionUpdate: "ls_permission", requestId: "7", toolCallId: "verify-tool", title: "需要在电脑上完成的 MCP 请求" })]);
    expect(logs.some((entry) => entry.includes("left for the Codex client on the computer"))).toBe(true);
    // The TUI answered: the card goes, and this host never sent an answer of its own.
    internal.onNotification("serverRequest/resolved", { threadId: "t1", requestId: 7 }, "own");
    expect(await answerOf(result)).toBe(ABANDON);
    expect(updates.at(-1)).toMatchObject({ sessionUpdate: "ls_permission_resolved", requestId: "7" });
  });

  it("is left open, with a card, on a thread joined in Codex's background server", async () => {
    const { internal, updates, ask } = harness();
    internal.inShared.add("t1");
    const result = ask("shared", 9);
    expect(await answerOf(result)).toBe("open");
    expect(updates).toEqual([expect.objectContaining({ sessionUpdate: "ls_permission", requestId: "shared-9", title: "需要在电脑上完成的 MCP 请求" })]);
    internal.onNotification("serverRequest/resolved", { threadId: "t1", requestId: 9 }, "shared");
    expect(await answerOf(result)).toBe(ABANDON);
  });

  it("is never answered, nor shown, for a thread this host has not joined", async () => {
    const { internal, updates, ask } = harness();
    internal.attached.clear();
    internal.kept.add("t1");
    expect(await answerOf(ask("own"))).toBe(ABANDON);
    expect(updates).toEqual([]);
  });
});
